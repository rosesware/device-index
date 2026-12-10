"""Read version labels published by hardware vendors. No files are flashed or downloaded."""
import datetime as dt
import html
from html.parser import HTMLParser
import re

PAGES = {
    'lianli':'https://lian-li.com/l-connect3/l3_update_manually/',
    'gw-htr':'https://shop.g-wolves.com/pages/g-wolves-htr-8k-wireless-mouse',
    'holly-m2':'https://www.hollyland.com/download/firmware/lark-m2',
    'fiio-ja11':'https://forum.fiio.com/note/showNoteContent.do?id=202406211150090736905',
    'audeze-max2':'https://www.audeze.com/pages/maxwell2-firmware-changelogs',
    'keychron-he':'https://www.keychron.com/pages/firmware-and-json-files-of-the-keychron-he-series-keyboards',
}
V=r'[vV]?\d+(?:\.\d+){1,6}'
class VisibleText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.values=[]
        self.omit=False
    def handle_starttag(self,tag,attributes):
        if tag in ('script','style'): self.omit=True
    def handle_endtag(self,tag):
        if tag in ('script','style'): self.omit=False
    def handle_data(self,value):
        text=' '.join(value.split())
        if text and not self.omit:self.values.append(text)

def text(html_string):
    return ' '.join(html.unescape(re.sub('<[^>]*>',' ',html_string)).split())

def iso(raw,fmt):
    return dt.datetime.strptime(raw,fmt).date().isoformat()

def read_page(source,data):
    s=data.decode('utf-8')
    reader=VisibleText()
    reader.feed(s)
    tokens=reader.values
    result=[]
    def add(model,version,date,method):
        result.append({'model':model,'version':version,'release_date':date,'method':method,
                       'source_url':PAGES[source],'type':'firmware','applicability':'confirm_exact_device'})
    if source=='lianli':
        for table in re.findall(r'(?is)<table\b[^>]*>.*?</table>',s):
            if not all(name in text(table) for name in ('Product Name','FW Version','Posted')):continue
            for line in re.findall(r'(?is)<tr\b[^>]*>.*?</tr>',table):
                cells=[text(c) for c in re.findall(r'(?is)<td\b[^>]*>(.*?)</td>',line)]
                if not cells or cells[0]=='Product Name':continue
                if len(cells)<4 or not re.fullmatch(V,cells[1]):raise ValueError('unexpected Lian Li table row')
                add('LIAN LI '+cells[0],cells[1],iso(cells[2],'%m-%d-%Y'),'L-Connect / pacote indicado')
    elif source=='holly-m2':
        chunks=re.findall(r'(?is)class="resource-firmware-item-version">\s*<h5>(.*?)</h5>\s*<p>(.*?)</p>',s)
        for label,date in chunks:
            m=re.fullmatch(r'(.+?)\s*--\s*('+V+')',text(label))
            if not m:raise ValueError('unrecognised Hollyland target')
            add('Hollyland LARK M2 · '+m[1],m[2],iso(text(date),'%Y-%m-%d'),'Downloads oficiais do LARK M2')
    elif source=='gw-htr':
        i=tokens.index('Firmware For 8K Version')
        if not re.fullmatch(V,tokens[i+1]):raise ValueError('unrecognised G-Wolves version')
        add('G-Wolves HTR 8K Wireless · página do conjunto',tokens[i+1],iso(tokens[i+2].strip('() '),'%m/%d/%Y'),'Pacotes distintos para rato e recetor; versão publicada ao nível da página')
    elif source=='fiio-ja11':
        for version in re.findall(r'\bJA\s?11\s+(V\d+(?:\.\d+)+) firmware changes are as follows', ' '.join(tokens),re.I):
            add('FiiO JA11',version,None,'Browser ou ferramenta local')
    elif source=='audeze-max2':
        for i,t in enumerate(tokens[:-2]):
            if t=='Version' and re.fullmatch(V,tokens[i+1]):
                add('Audeze Maxwell 2',tokens[i+1],iso(tokens[i+2],'%m/%d/%y'),'Changelog público; ferramenta indicada pelo fabricante')
    elif source=='keychron-he':
        # Only the version immediately following a named firmware link is attributed.
        # Layout JSON files and notes that cannot be assigned uniquely are excluded.
        for i,t in enumerate(tokens[:-1]):
            m=re.fullmatch(r'Download (.+?\b(?:ANSI|ISO|JIS)\b.*?) Firmware',t,re.I)
            if not m:continue
            v=re.match(r'\*?Firmware version ('+V+r')\s+updated on ([A-Z][a-z]+ \d{1,2}, \d{4})',tokens[i+1],re.I)
            if v:
                try:date=iso(v[2],'%B %d, %Y')
                except ValueError:date=None
                add('Keychron '+m[1],v[1],date,'Ficheiro por layout; consultar método do modelo')
                result[-1]['date_as_published']=v[2]
    if not result:raise ValueError('no recognised published versions for '+source)
    return result
