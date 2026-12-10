"""Publish public update metadata. Without --publish, perform a read-only dry run."""
import argparse
import concurrent.futures
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zlib
import peripherals

ROOT = Path(__file__).resolve().parents[1]
LVFS = 'https://cdn.fwupd.org/downloads/firmware.xml.zst'
ASUS = 'https://www.asus.com/support/api/product.asmx/GetPDBIOS?'
SCHEMA = """
CREATE TABLE IF NOT EXISTS kore_feed (
 source TEXT PRIMARY KEY, generation TEXT NOT NULL, verified_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kore_feed_row (
 source TEXT NOT NULL, generation TEXT NOT NULL, item TEXT NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(source,generation,item)
);
CREATE VIEW IF NOT EXISTS kore_public_updates AS
 SELECT r.source,r.item,r.payload,f.verified_at FROM kore_feed_row r
 JOIN kore_feed f ON f.source=r.source AND f.generation=r.generation;
"""

def fetch(url, limit):
    for attempt in range(3):
        try:
            request = urllib.request.Request(url, headers={'User-Agent':'kore-catalog/1.0'})
            with urllib.request.urlopen(request, timeout=30) as reply:
                data = reply.read(limit+1)
            if len(data)>limit:
                raise ValueError('response exceeds expected size')
            return data
        except urllib.error.HTTPError as error:
            if error.code not in (429, 500, 502, 503, 504) or attempt==2:
                raise
            delay = error.headers.get('Retry-After','')
            if delay.isdecimal() and int(delay)>120:
                raise
            time.sleep(int(delay) if delay.isdecimal() else 2**(attempt+1))
        except (TimeoutError,urllib.error.URLError):
            if attempt==2:
                raise
            time.sleep(2**(attempt+1))

def compact(value):
    return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'))

def stable_id(value):
    return hashlib.sha256(value.encode()).hexdigest()

def verified_lvfs(data, jcat):
    # The compressed catalog may include trailing transport padding.
    items=json.loads(zlib.decompress(jcat,31))['Items']
    digest=hashlib.sha256(data).hexdigest()
    signatures=[b['Data'] for item in items
                if any(b['Kind']==1 and b['Data'].lower()==digest for b in item['Blobs'])
                for b in item['Blobs'] if b['Kind']==3]
    with tempfile.TemporaryDirectory() as folder:
        local=Path(folder)
        metadata=local/'metadata.zst'
        signature=local/'signature.pem'
        metadata.write_bytes(data)
        for sig in signatures:
            signature.write_text(sig)
            result=subprocess.run(['openssl','cms','-verify','-binary','-inform','PEM',
                '-in',str(signature),'-content',str(metadata),'-CAfile',str(ROOT/'tools/LVFS-CA.pem'),
                '-purpose','any','-out',os.devnull],capture_output=True)
            if result.returncode==0:
                return subprocess.check_output(['zstd','-dc',str(metadata)])
    raise ValueError('LVFS signature or SHA-256 did not validate')

def lvfs_rows(xml):
    root=ET.fromstring(xml)
    rows={}
    if root.tag!='components' or root.get('origin')!='lvfs':
        raise ValueError('unexpected LVFS document')
    for component in root.findall('component'):
        conditions={k:[ET.tostring(e,encoding='unicode') for e in component.findall(k)]
                    for k in ('provides','requires','recommends','custom','branch')}
        for release in component.findall('releases/release'):
            rid=release.attrib['id']
            row={'model':component.findtext('name'),'vendor':component.findtext('developer_name'),
                 'appstream_id':component.findtext('id'),'variant':component.findtext('name_variant_suffix'),
                 'conditions':conditions,'version':release.attrib['version'],
                 'unix_time':release.get('timestamp'),'source_url':'https://fwupd.org/lvfs/devices/'+urllib.parse.quote(component.findtext('id'),safe=''),
                 'release_id':rid,'type':'firmware','platform_applicability':'requires_validation',
                 'release_requirements':[ET.tostring(e,encoding='unicode') for e in release.findall('requires')],
                 'artifact_sha256':[e.text for e in release.findall("artifacts/artifact/checksum[@type='sha256']")]}
            key=rid+':'+stable_id(compact([component.findtext('id'),conditions,component.findtext('name_variant_suffix')]))
            value=compact(row)
            if key in rows and value!=rows[key]:
                raise ValueError('ambiguous LVFS release')
            rows[key]=value
    if not rows:
        raise ValueError('empty LVFS catalog')
    return rows

def asus_rows(model, data):
    body=json.loads(data)
    if body.get('Status')!='SUCCESS' or not body.get('Result'):
        raise ValueError('ASUS returned no confirmed catalog')
    rows={}
    for group in body['Result']['Obj']:
        for entry in group['Files']:
            if not entry.get('Version') or not entry.get('Id'):
                raise ValueError('ASUS release without ID or version')
            row={'model':model,'type':group['Name'],'version':entry['Version'],'title':entry.get('Title'),
                 'release_date':entry.get('ReleaseDate'),'description_html':entry.get('Description'),
                 'published_sha256':entry.get('sha256'),'source_id':entry['Id'],
                 'source_url':'https://www.asus.com/supportonly/'+urllib.parse.quote(model,safe='')+'/helpdesk_bios/',
                 'artifact_url':(entry.get('DownloadUrl') or {}).get('Global')}
            key=group['Name']+':'+entry['Id']
            if key in rows and rows[key]!=compact(row):
                raise ValueError('ambiguous ASUS release')
            rows[key]=compact(row)
    if not rows:
        raise ValueError('ASUS returned an empty catalog')
    return rows

def collect_asus(model):
    url=ASUS+urllib.parse.urlencode({'website':'global','model':model,'cpu':''},quote_via=urllib.parse.quote)
    try:
        return 'asus:'+model,asus_rows(model,fetch(url,5_000_000)),None
    except Exception as error:
        return 'asus:'+model,None,str(error)
    finally:
        time.sleep(0.65)

def sql_literal(value):
    return "'"+value.replace("'","''")+"'"

class Publisher:
    def __init__(self,db,publish):
        self.db=db
        self.publish=publish
        self.active={}
        self.pending=[]
        self.size=0
        if publish:
            if not db or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*',db):
                raise ValueError('configure KORE_D1_DATABASE_NAME')
            self.execute_file(SCHEMA)
            raw=subprocess.check_output(['wrangler','d1','execute',db,'--remote','--json',
                                         '--command','SELECT source,generation FROM kore_feed'])
            self.active={r['source']:r['generation'] for result in json.loads(raw) for r in result['results']}

    def execute_file(self,sql):
        with tempfile.TemporaryDirectory() as folder:
            filename=Path(folder)/'observations.sql'
            filename.write_text(sql,encoding='utf-8')
            subprocess.run(['wrangler','d1','execute',self.db,'--remote','--file',str(filename),'--yes'],check=True)

    def append(self,line):
        size=len(line.encode())
        if size>95_000:
            raise ValueError('SQL statement too large')
        if self.size+size>2_500_000:
            self.flush()
        self.pending.append(line)
        self.size+=size

    def flush(self):
        if self.pending and self.publish:
            self.execute_file('\n'.join(self.pending))
        self.pending.clear()
        self.size=0

    def observe(self,source,rows):
        digest=hashlib.sha256()
        for key in sorted(rows):
            digest.update(compact([key,rows[key]]).encode()+b'\n')
        generation=digest.hexdigest()
        now=dt.datetime.now(dt.timezone.utc).isoformat()
        s,g,t=map(sql_literal,(source,generation,now))
        new=self.active.get(source)!=generation
        if new:
            statements=[]
            for key,payload in rows.items():
                stmt=f'INSERT OR IGNORE INTO kore_feed_row VALUES({s},{g},{sql_literal(key)},{sql_literal(payload)});'
                if len(stmt.encode())>95_000:
                    raise ValueError('feed contains a row exceeding statement limit')
                statements.append(stmt)
            for stmt in statements:
                self.append(stmt)
        self.append(f'INSERT INTO kore_feed VALUES({s},{g},{t}) ON CONFLICT(source) DO UPDATE SET generation=excluded.generation,verified_at=excluded.verified_at;')
        if new:
            self.append(f'DELETE FROM kore_feed_row WHERE source={s} AND generation<>(SELECT generation FROM kore_feed WHERE source={s});')
        return len(rows)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--publish',action='store_true')
    parser.add_argument('--watchlist',type=Path,default=ROOT/'asus-watchlist.json')
    args=parser.parse_args()
    publisher=Publisher(os.environ.get('KORE_D1_DATABASE_NAME'),args.publish)
    results=[]
    try:
        rows=lvfs_rows(verified_lvfs(fetch(LVFS,25_000_000),fetch(LVFS+'.jcat',2_000_000)))
    except Exception as error:
        results.append(('lvfs',0,str(error)))
    else:
        results.append(('lvfs',publisher.observe('lvfs',rows),None))
    for name,url in peripherals.PAGES.items():
        try:
            observed=peripherals.read_page(name,fetch(url,15_000_000))
            rows={compact([r['model'],r['version']]):compact(r) for r in observed}
        except Exception as error:
            results.append((name,0,str(error)))
            continue
        results.append((name,publisher.observe(name,rows),None))
    models=list(dict.fromkeys(json.loads(args.watchlist.read_text())))
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for source,rows,error in pool.map(collect_asus,models):
            count=publisher.observe(source,rows) if rows else 0
            results.append((source,count,error))
    publisher.flush()
    Path('kore-sync-log.json').write_text(json.dumps(results,ensure_ascii=False,indent=2))
    failures=sum(bool(error) for _,_,error in results)
    print(f'{len(results)} sources; {failures} errors; {sum(n for _,n,_ in results)} observations.')
    return int(bool(failures))

if __name__=='__main__':
    sys.exit(main())
