"""The ASUS release pilot: reads the public ASUS support reply for the catalog's own ASUS boards only (no D1, no credentials) and
publishes two small static files, the release index and the manifest that describes its generation. It writes them only when the
publication changed or the last write is older than the heartbeat, so an hourly run commits nothing on a quiet hour."""
import argparse
import datetime as dt
import hashlib
import json
from pathlib import Path
import sys
import time

import sync

HEARTBEAT=dt.timedelta(hours=20)  # an unchanged index is re-stamped this often at most: freshness data, one commit a day

def collect_release(model):
    url=sync.ASUS+sync.urllib.parse.urlencode({'website':'global','model':model,'cpu':''},quote_via=sync.urllib.parse.quote)
    try:
        return model,sync.asus_release(sync.fetch(url,5_000_000)),None
    except Exception as error:
        return model,None,str(error)
    finally:
        time.sleep(0.65)

def publication(index):
    """What a reader acts on: the board, its version, its date and its state. Timestamps are freshness, not publication."""
    return {k:(e.get('model'),e.get('version'),e.get('releaseDate'),'failed' if e.get('state')=='failed' else 'ok') for k,e in ((index or {}).get('entries') or {}).items()}

def versions(index):
    return {k:(e.get('model'),e.get('version'),e.get('releaseDate')) for k,e in ((index or {}).get('entries') or {}).items()}

def encode(doc):
    return (json.dumps(doc,indent=2,sort_keys=True)+'\n').encode('utf-8')

def stamp(now):
    return now.strftime('%Y-%m-%dT%H:%M:%SZ')

def plan(previous,index,now):
    """True when the new index should replace the published one."""
    if previous is None or publication(previous)!=publication(index):
        return True
    try:
        last=dt.datetime.strptime(previous['checkedAt'],'%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=dt.timezone.utc)
    except (KeyError,ValueError,TypeError):
        return True
    return now-last>=HEARTBEAT

def outcome_of(targets,outcomes):
    got=sum(1 for t in targets if (outcomes.get(t['model']) or {}).get('release'))
    return 'ok' if targets and got==len(targets) else ('partial' if got else 'failed')

def build_manifest(index_bytes,index,previous_index,previous,targets,outcomes,catalog_generated,now):
    """One versioned manifest per index generation. attempt is this run, success the last run that read every board, and observation
    the last time a board's published version or date changed. releases pins the exact bytes of the index it was written with."""
    at=stamp(now)
    outcome=outcome_of(targets,outcomes)
    before=previous or {}
    changed=versions(previous_index)!=versions(index)
    return {'schemaVersion':1,'generatedAt':at[:10],
            'attempt':{'at':at,'outcome':outcome},
            'success':{'at':at if outcome=='ok' else (before.get('success') or {}).get('at')},
            'observation':{'at':at if changed or not before.get('observation') else before['observation'].get('at')},
            'releases':{'file':'asus-releases.json','bytes':len(index_bytes),'sha256':hashlib.sha256(index_bytes).hexdigest()},
            'catalog':{'generatedAt':catalog_generated}}

def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError,ValueError):
        return None

def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--index',type=Path,required=True)
    parser.add_argument('--manifest',type=Path,required=True)
    parser.add_argument('--catalog',type=Path,required=True)
    args=parser.parse_args(argv)
    now=dt.datetime.now(dt.timezone.utc)
    targets=sync.catalog_targets(args.catalog)
    outcomes={}
    for model in dict.fromkeys(t['model'] for t in targets):
        _,release,error=collect_release(model)
        outcomes[model]={'release':release,'error':error}
    previous=read_json(args.index)
    index=sync.release_index(targets,outcomes,previous,now)
    manifest=read_json(args.manifest)
    if plan(previous,index,now):
        data=encode(index)
        built=build_manifest(data,index,previous,manifest,targets,outcomes,(read_json(args.catalog) or {}).get('generatedAt'),now)
        args.index.write_bytes(data)
        args.manifest.write_bytes(encode(built))
        print(f'published {len(index["entries"])} of {len(targets)} boards, {built["attempt"]["outcome"]}')
    else:
        print(f'unchanged: {len(index["entries"])} of {len(targets)} boards, nothing written')
    # a run that read no board at all is red, whether or not anything was written
    return 1 if outcome_of(targets,outcomes)=='failed' else 0

if __name__=='__main__':
    sys.exit(main())
