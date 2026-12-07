"""Archive document-owned HTML resources as data. Never run embedded scripts."""
import hashlib,pathlib,json,re
from html.parser import HTMLParser

class VisibleText(HTMLParser):
    def __init__(self):super().__init__();self.skip=0;self.lines=[];self.dynamic=False
    def handle_starttag(self,tag,attrs):
        if tag in ('script','style','noscript'):self.skip+=1
        if tag in ('script','canvas'):self.dynamic=True
        if tag in ('p','div','tr','li','h1','h2','h3','h4','br'):self.lines.append('\n')
    def handle_endtag(self,tag):
        if tag in ('script','style','noscript') and self.skip:self.skip-=1
        if tag in ('p','div','tr','li','h1','h2','h3','h4'):self.lines.append('\n')
    def handle_data(self,value):
        if not self.skip:self.lines.append(value)
    def text(self):return '\n'.join(line.strip() for line in ''.join(self.lines).splitlines() if line.strip() and line.strip() not in ('Loading...','Loading…'))

class LiteralReader:
    """Decode only JS data literals. Expressions, function calls and property access are rejected."""
    def __init__(self,text):self.text=text;self.offset=0;self.count=0
    def space(self):
        while self.offset<len(self.text) and self.text[self.offset].isspace():self.offset+=1
    def string(self):
        quote=self.text[self.offset];self.offset+=1;out=[]
        while self.offset<len(self.text):
            char=self.text[self.offset];self.offset+=1
            if char==quote:return ''.join(out)
            if ord(char)<32:raise ValueError('control character')
            if char=='\\':
                char=self.text[self.offset];self.offset+=1
                if char in ('u','x'):
                    size=4 if char=='u' else 2;value=self.text[self.offset:self.offset+size]
                    if len(value)!=size or not re.fullmatch('[0-9a-fA-F]+',value):raise ValueError('escape')
                    out.append(chr(int(value,16)));self.offset+=size;continue
                escapes={'n':'\n','r':'\r','t':'\t','b':'\b','f':'\f','/':'/','\\':'\\',"'":"'",'"':'"'}
                if char not in escapes:raise ValueError('escape')
                char=escapes[char]
            out.append(char)
        raise ValueError('unterminated string')
    def value(self,depth=0):
        self.space();self.count+=1
        if depth>48 or self.count>50000:raise ValueError('literal limit')
        char=self.text[self.offset]
        if char in ('"',"'"):return self.string()
        if char in '[{':
            self.offset+=1;array=char=='[';result=[] if array else {};end=']' if array else '}'
            self.space()
            while self.text[self.offset]!=end:
                if array:result.append(self.value(depth+1))
                else:
                    self.space()
                    if self.text[self.offset] in ('"',"'"):key=self.string()
                    else:
                        match=re.match(r'[A-Za-z_$][\w$]*',self.text[self.offset:])
                        if not match:raise ValueError('key')
                        key=match[0];self.offset+=len(key)
                    self.space()
                    if self.text[self.offset]!=':':raise ValueError('colon')
                    self.offset+=1
                    if key in result:raise ValueError('duplicate key')
                    result[key]=self.value(depth+1)
                self.space()
                if self.text[self.offset]==end:break
                if self.text[self.offset]!=',':raise ValueError('expression')
                self.offset+=1;self.space()
            self.offset+=1;return result
        match=re.match(r'(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w.$])',self.text[self.offset:])
        if not match:raise ValueError('expression')
        self.offset+=len(match[0]);return json.loads(match[0])

def literal_data(html):
    values=[]
    for script in re.findall(r'<script\b[^>]*>(.*?)</script\s*>',html,re.S|re.I):
        for match in re.finditer(r'\b(?:const|let|var)\s+(DATA|data)\s*=\s*',script):
            try:
                reader=LiteralReader(script[match.end():]);value=reader.value();reader.space()
                if reader.offset<len(reader.text) and reader.text[reader.offset] not in ';,':continue
                if isinstance(value,(list,dict)):values.append({'variable':match[1],'value':value})
            except (ValueError,IndexError,OverflowError):continue
    return values

def archive_html(document,data_root):
    result={};references=(document.get('reference_map') or {}).get('html5-block') or {}
    for key,reference in references.items():
        try:
            if not data_root:raise RuntimeError('尚未配置内嵌原文资源目录')
            raw=reference.get('path','');raw=raw[1:] if raw.startswith('@') else raw
            path=pathlib.Path(raw).resolve();base=pathlib.Path.cwd().resolve()
            if not path.is_relative_to(base) or not path.is_file():raise RuntimeError('内嵌原文资源不在本次采集目录')
            if path.stat().st_size>20*1024*1024:raise RuntimeError('内嵌原文资源超过 20 MB')
            content=path.read_bytes();html=content.decode('utf-8');asset=hashlib.sha256(content).hexdigest()+'.bin'
            target=pathlib.Path(data_root)/'raw'/'assets'/asset;target.parent.mkdir(parents=True,exist_ok=True)
            if not target.exists():target.write_bytes(content);target.chmod(0o400)
            parser=VisibleText();parser.feed(html)
            result[key]={'referenceId':key,'asset':asset,'mime':'text/html','name':path.name,'size':len(content),'html':html,'visibleText':parser.text(),'dynamic':parser.dynamic,'literalData':literal_data(html)}
        except Exception as error:result[key]={'error':str(error)[:250]}
    return result

def attach_html(normalized,resources):
    by_asset={item['asset']:item for item in resources if item.get('asset')}
    attachments=normalized.setdefault('attachments',[]);known={item.get('asset') for item in attachments}
    dynamic=0;saved=0;pending=0
    for component in normalized.get('components',[]):
        if component['type']!='html5-block':continue
        resource=by_asset.get(component.get('captured-asset'))
        if not resource:continue
        saved+=1;dynamic+=int(resource['dynamic']);data=resource.get('literalData',[])
        if resource['dynamic'] and not data:pending+=1
        if resource['asset'] not in known:
            attachments.append({key:resource[key] for key in ('asset','mime','name','size')});known.add(resource['asset'])
        normalized['blocks'].append({'id':component['id'],'type':'html5','heading':component.get('heading',''),
            'text':resource['visibleText']+('\n\n[内嵌图表原始数据]\n'+json.dumps(data,ensure_ascii=False) if data else ''),'visibleText':resource['visibleText'],'literalData':data,
            'asset':resource['asset'],'renderState':'data' if data else 'pending' if resource['dynamic'] else 'static','sourceBlockId':component['id']})
    return {'saved':saved,'dynamic':dynamic,'pending':pending}
