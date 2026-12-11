"""Bounded, resumable Feishu capture helpers and CLI entry point.

Only configured sources are read. Raw content is data, never shell instructions.
Each published bundle is immutable; index publication happens last.
"""
import argparse,base64,datetime,fcntl,hashlib,json,mimetypes,os,pathlib,re,shutil,struct,subprocess,sys,tempfile,time,urllib.parse
from capture_source import capture,ENV,LARK_BIN,ReadError,COMMANDS

TZ=datetime.timezone(datetime.timedelta(hours=8))
HELP_CACHE={}
def now():return datetime.datetime.now(datetime.timezone.utc).isoformat()
def dump(value):return json.dumps(value,ensure_ascii=False,separators=(',',':'))
def sha(value):return hashlib.sha256(value).hexdigest()
def atomic(path,content):
    path=pathlib.Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        f.write(content.encode() if isinstance(content,str) else content);f.flush();os.fsync(f.fileno());tmp=f.name
    os.chmod(tmp,0o600);os.replace(tmp,path)
class CliReadError(RuntimeError):
    def __init__(self,error):
        self.safe_error=error
        super().__init__('飞书读取失败：'+dump(error))
class PageReadError(RuntimeError):
    def __init__(self,message,items,raw,cause=None):
        self.items=items;self.raw=raw
        self.safe_error=getattr(cause,'safe_error',None)
        super().__init__(message)
def safe_cli_error(error,exit_code):
    return ReadError(error,exit_code).safe_error
def cli_version():
    try:
        result=subprocess.run([LARK_BIN,'--version'],env=ENV,capture_output=True,text=True,timeout=10)
        match=re.fullmatch(r'\s*lark-cli version ([0-9]+\.[0-9]+\.[0-9]+[a-zA-Z0-9.+-]*)\s*',result.stdout)
        return match.group(1) if result.returncode==0 and match else 'unknown'
    except Exception:return 'unknown'
def json_objects(raw):
    decoder=json.JSONDecoder();objects=[];consumed=0
    for match in re.finditer(r'(?m)^\s*\{',raw):
        offset=match.end()-1
        if offset<consumed:continue
        try:value,end=decoder.raw_decode(raw[offset:])
        except ValueError:continue
        consumed=offset+end
        if isinstance(value,dict):objects.append(value)
    return objects
def _is_rate_limit_safe_error(safe):
    if not isinstance(safe,dict):return False
    code=str(safe.get('code') or '')
    subtype=str(safe.get('subtype') or '')
    msg=str(safe.get('message') or '')
    return code in ('429','99991400') or subtype=='rate_limit' or bool(re.search(r'rate[_ -]?limit|too many requests|限流|频率',msg,re.I))

def cli_result(args,cwd,projected=False,timeout=240,input_data=None,retry_waits=(2,5,12)):
    argv=[LARK_BIN,'--as','user',*args,'--format','json']
    for wait in (*retry_waits,None):
        record={'argv':argv,'kind':'read'};COMMANDS.append(record)
        result=subprocess.run(argv,cwd=cwd,env={**ENV,'TZ':'Asia/Shanghai'},capture_output=True,text=True,timeout=timeout,
                              **({'input':input_data} if input_data is not None else {}))
        record['exit']=result.returncode
        stdout=json_objects(result.stdout);stderr=json_objects(result.stderr)
        def native_envelope(value):return 'ok' not in value and type(value.get('code')) is int and ('data' in value or 'msg' in value)
        envelopes=[value for value in stdout+stderr if 'ok' in value or native_envelope(value)]
        failures=[value for value in envelopes if ('ok' in value and (value.get('ok') is not True or value.get('error'))) or (native_envelope(value) and value['code']!=0)]
        envelope=next((value for value in stdout if value.get('ok') is True),None)
        if envelope is None:envelope=next((value for value in stdout if native_envelope(value) and value['code']==0),None)
        data=envelope.get('data') if envelope else None
        item_errors=[]
        if isinstance(data,dict):
            if data.get('error'):item_errors.append(data['error'])
            for key in ('notes','minutes','meetings'):
                for item in data.get(key,[]) if isinstance(data.get(key),list) else []:
                    if isinstance(item,dict) and item.get('error'):item_errors.append(item['error'])
        if result.returncode or failures or item_errors:
            error=(failures[0].get('error') or {**failures[0],'message':failures[0].get('msg','飞书原生接口读取失败')}) if failures else item_errors[0] if item_errors else {}
            safe=safe_cli_error(error,result.returncode);record['safeError']=safe
            if item_errors:record['itemErrors']=[safe_cli_error(item,result.returncode) for item in item_errors]
            if wait is not None and _is_rate_limit_safe_error(safe):
                time.sleep(wait);continue
            raise CliReadError(safe)
        if len([value for value in stdout if 'ok' in value or native_envelope(value)])>1:raise RuntimeError('飞书返回多个 JSON 信封，无法确认唯一原始结果')
        if envelope and envelope.get('identity') not in (None,'user'):raise RuntimeError('飞书返回身份与绑定用户身份不一致')
        if projected and not envelope and len(stdout)==1:
            data=stdout[0];envelope=stdout[0]
        if not isinstance(data,dict):raise RuntimeError('飞书命令未返回有效 JSON 数据对象')
        return {'data':data,'response':envelope,'request':dict(record)}
def call(args,cwd):return cli_result(args,cwd)['data']
def command_flags(command,cwd):
    key=tuple(command)
    if key not in HELP_CACHE:
        argv=[LARK_BIN,*command,'--help']
        result=subprocess.run(argv,cwd=cwd,env=ENV,capture_output=True,text=True,timeout=30)
        flags=set(re.findall(r'(?m)^\s*(?:-[a-zA-Z],\s+)?(--[a-zA-Z-]+)\b',result.stdout)) if result.returncode==0 else set()
        HELP_CACHE[key]=flags
        COMMANDS.append({'argv':argv,'kind':'help','exit':result.returncode,'flags':sorted(flags)})
    return HELP_CACHE[key]
def message_args(command,cwd,parameters):
    flags=command_flags(command,cwd)
    sort='--sort' if '--sort' in flags else '--order' if '--order' in flags else None
    required={'--page-size','--page-token','--format',*parameters[::2]}
    if not sort or not required.issubset(flags):raise RuntimeError('当前 CLI 不支持限定范围的消息分页契约')
    downloads='--download-resources' in flags
    args=[*command,*parameters,sort,'asc','--page-size','25' if downloads else '50']
    if downloads:args.append('--download-resources')
    return args,downloads
def pages(args,cwd,key):
    out=[];raw=[];seen=set()
    while True:
        try:data=call(args,cwd)
        except Exception as error:raise PageReadError(str(error),out,raw,error) from error
        if not isinstance(data.get(key),list):raise PageReadError('飞书分页消息列表缺失',out,raw)
        raw.append({'data':data,'args':list(args)});out.extend(data[key])
        if data.get('has_more') is False:return out,raw
        if data.get('has_more') is not True:raise PageReadError('飞书分页完整性字段缺失',out,raw)
        token=data.get('page_token')
        if not isinstance(token,str) or not token or token in seen:raise PageReadError('飞书分页游标缺失或重复',out,raw)
        seen.add(token);args=[x for x in args]
        if args[:3] == ['api','GET',MESSAGE_PATH]:
            at = args.index('--params')+1
            params = json.loads(args[at]);params['page_token'] = token;args[at] = dump(params)
            continue
        if '--page-token' in args:
            offset=args.index('--page-token');del args[offset:offset+2]
        args+=['--page-token',token]
def parse_time(value):
    if isinstance(value,(int,float)) or isinstance(value,str) and value.isdigit():
        n=float(value);return datetime.datetime.fromtimestamp(n/1000 if n>1e11 else n,datetime.timezone.utc)
    d=datetime.datetime.fromisoformat(value.replace('Z','+00:00'));return d if d.tzinfo else d.replace(tzinfo=TZ)
def inside(value,window):return parse_time(window['start'])<=parse_time(value)<parse_time(window['end'])
def resource_path(path,cwd):
    p=pathlib.Path(path);p=p if p.is_absolute() else pathlib.Path(cwd)/p;p=p.resolve()
    if not p.is_relative_to(pathlib.Path(cwd).resolve()):raise RuntimeError('资源路径不在本次采集目录')
    if not p.is_file():raise RuntimeError('飞书返回的附件文件未找到')
    return p
def resource(path,cwd):
    return resource_path(path,cwd).read_bytes()
def attachment_format(data,name):
    mime=mimetypes.guess_type(name)[0] or 'application/octet-stream';ext='bin'
    if data.startswith(b'\x89PNG\r\n\x1a\n'):ext,mime='png','image/png'
    elif data.startswith(b'\xff\xd8'):ext,mime='jpg','image/jpeg'
    elif data.startswith((b'GIF87a',b'GIF89a')):ext,mime='gif','image/gif'
    elif data[:4]==b'RIFF' and data[8:12]==b'WEBP':ext,mime='webp','image/webp'
    return ext,mime
def image_dimensions(data):
    if not isinstance(data,(bytes,bytearray)):return None
    if data.startswith(b'\x89PNG\r\n\x1a\n') and len(data)>=24:
        w,h=struct.unpack('>II',data[16:24])
        return (w,h) if w>0 and h>0 else None
    if data.startswith((b'GIF87a',b'GIF89a')) and len(data)>=10:
        w,h=struct.unpack('<HH',data[6:10])
        return (w,h) if w>0 and h>0 else None
    if data[:4]==b'RIFF' and data[8:12]==b'WEBP' and len(data)>=30:
        chunk=data[12:16]
        if chunk==b'VP8 ':
            w,h=struct.unpack('<HH',data[26:30])
            w,h=w&0x3fff,h&0x3fff
            return (w,h) if w>0 and h>0 else None
        if chunk==b'VP8L' and len(data)>=25:
            b0,b1,b2,b3=data[21:25]
            w=((b1&0x3F)<<8|b0)+1
            h=((b3&0x0F)<<10|b2<<2|(b1>>6))+1
            return (w,h) if w>0 and h>0 else None
        if chunk==b'VP8X':
            w=int.from_bytes(data[24:27],'little')+1
            h=int.from_bytes(data[27:30],'little')+1
            return (w,h) if w>0 and h>0 else None
    if data.startswith(b'\xff\xd8'):
        idx=2;n=len(data)
        while idx+4<=n:
            if data[idx]!=0xFF:break
            while idx<n and data[idx]==0xFF:idx+=1
            if idx>=n:break
            marker=data[idx];idx+=1
            if marker in (0xD8,0xD9):continue
            if idx+2>n:break
            seg_len=struct.unpack('>H',data[idx:idx+2])[0]
            if seg_len<2 or idx+seg_len>n:break
            if marker in (0xC0,0xC1,0xC2,0xC3,0xC5,0xC6,0xC7,0xC9,0xCA,0xCB,0xCD,0xCE,0xCF) and seg_len>=7:
                h,w=struct.unpack('>HH',data[idx+3:idx+7])
                return (w,h) if w>0 and h>0 else None
            idx+=seg_len
    return None
def attach(data,name,assets):
    if len(data)>10*1024*1024 or sum(len(v) for v in assets.values())+len(data)>20*1024*1024:raise RuntimeError('附件超过试点容量，原文已保留并标记缺口')
    ext,mime=attachment_format(data,name)
    filename=sha(data)+'.'+ext;assets[filename]=data
    meta={'asset':filename,'mime':mime,'name':name,'size':len(data),'version':sha(data)}
    if mime.startswith('image/'):
        dims=image_dimensions(data)
        if dims:
            meta['width'],meta['height']=dims
            if dims[0]<72 and dims[1]<72:meta['decorative']=True
    return meta
def stage_chat_attachment(file,cwd,staging_root,assets):
    path=resource_path(file['local_path'],cwd)
    size=path.stat().st_size
    if type(file.get('size_bytes')) is int and file['size_bytes']>=0 and size!=file['size_bytes']:
        raise RuntimeError('下载文件大小与飞书返回的大小不一致')
    if size>2*1024*1024*1024:raise RuntimeError('单个附件超过 2 GB 归档容量')
    name=pathlib.Path(file['local_path']).name
    with path.open('rb') as stream:
        header=stream.read(65536)
        ext,mime=attachment_format(header[:16],name)
        stream.seek(0)
        digest=hashlib.sha256()
        for chunk in iter(lambda:stream.read(1024*1024),b''):digest.update(chunk)
    checksum=digest.hexdigest();filename=checksum+'.'+ext
    if filename not in assets:
        if sum(asset['size'] for asset in assets.values())+size>4*1024*1024*1024:
            raise RuntimeError('本次附件总量超过 4 GB 归档容量')
        target=pathlib.Path(staging_root)/filename
        shutil.copyfile(path,target);target.chmod(0o400)
        assets[filename]={'staged':True,'size':size}
    meta={'asset':filename,'mime':mime,'name':name,'size':size,'version':checksum}
    if mime.startswith('image/'):
        dims=image_dimensions(header)
        if dims:
            meta['width'],meta['height']=dims
            if dims[0]<72 and dims[1]<72:meta['decorative']=True
    return meta
def message_resource_keys(message):
    """Return resource identifiers from message metadata without opening any files."""
    if message.get('deleted') is True:
        return []
    content = message.get('content')
    if isinstance(content, str):
        try:
            content = json.loads(content)
        except ValueError:
            return []
    kind = message.get('msg_type', message.get('message_type'))
    if kind not in ('image', 'file', 'audio', 'video', 'media', 'post'):
        return []
    keys = {}
    def visit(value):
        if isinstance(value, list):
            for child in value:
                visit(child)
        elif isinstance(value, dict):
            for name, child in value.items():
                if name in ('image_key', 'file_key') and isinstance(child, str) and re.fullmatch(r'(?:img|file)_[a-zA-Z0-9_-]+', child):
                    keys[child] = 'image' if name == 'image_key' else 'file'
                elif isinstance(child, (list, dict)):
                    visit(child)
    visit(content)
    return list(keys.items())
def read_reply_resources(message,cwd):
    resources = []
    for key, kind in message_resource_keys(message):
        target = pathlib.Path('thread-resources') / sha((message['message_id'] + ':' + key).encode())
        (cwd / target).mkdir(parents=True, exist_ok=True)
        data = call(['im', '+messages-resources-download', '--message-id', message['message_id'],
                     '--file-key', key, '--type', kind, '--output', str(target / 'asset')], cwd)
        path = data.get('saved_path') or data.get('local_path')
        if not path:
            raise RuntimeError('飞书未返回指定回复的附件文件')
        resources.append({'local_path': path, 'size_bytes': data.get('size_bytes')})
    return resources
MESSAGE_PATH = '/open-apis/im/v1/messages'

class MessageOutsideScope(ValueError):
    pass

def raw_chat_pages(source, window, cwd):
    start = parse_time(window['start']).timestamp()
    end = parse_time(window['end']).timestamp()
    # The list takes whole seconds. The caller clips its reply at millisecond precision.
    params = {'container_id_type': 'chat', 'container_id': source['chatId'],
              'start_time': str(int(start)), 'end_time': str(int(end) + (end % 1 > 0)),
              'sort_type': 'ByCreateTimeAsc', 'page_size': 50}
    return pages(['api','GET', MESSAGE_PATH,'--params', dump(params)], cwd, 'items')

class ChatRuleError(ValueError):
    def __init__(self, reason, items=(), parents=()):
        super().__init__(reason)
        # Store only response shape. No message body, sender or access token enters diagnostics.
        self.detail = {'rule':reason,'returned':len(items),'parents':len(parents),
                       'distinctParents':len({json.dumps(p,sort_keys=True) for p in parents}),
                       'linked':sum(isinstance(row,dict) and bool(row.get('upper_message_id')) for row in items)}
        self.detail['samples'] = [
            {'createdMs':str(p['create_time']) if re.fullmatch(r'[0-9]{13}',str(p.get('create_time',''))) else None,
             'updatedMs':str(p['update_time']) if re.fullmatch(r'[0-9]{13}',str(p.get('update_time',''))) else None,
             'edited':p.get('updated') if isinstance(p.get('updated'),bool) else None,
             'withdrawn':p.get('deleted') if isinstance(p.get('deleted'),bool) else None,
             'bodyDigest':sha(dump(message_content(p)).encode())[:16] if not p.get('deleted') and message_content(p) is not None else None}
            for p in parents[:4]]


def raw_chat_message(source, message_id, window, cwd):
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,256}', message_id):
        raise ValueError('消息编号无效')
    data = call(['api','GET',MESSAGE_PATH + '/' + message_id], cwd)
    items = data.get('items') if isinstance(data,dict) else None
    if not isinstance(items,list):
        raise ChatRuleError('missing_parent')
    matches = [row for row in items if isinstance(row,dict) and row.get('message_id') == message_id and not row.get('upper_message_id')]
    if not matches:
        raise ChatRuleError('missing_parent',items)
    if any(row.get('chat_id') != source['chatId'] for row in matches):
        raise MessageOutsideScope('原始单条消息与获准入口不一致')
    item = matches[0]
    if any(row != item for row in matches[1:]):
        raise ChatRuleError('conflicting_parent',items,matches)
    if not re.fullmatch(r'[0-9]{13}',str(item.get('create_time',''))):
        raise ChatRuleError('invalid_revision',items,matches)
    if not inside(item['create_time'],window):
        raise MessageOutsideScope('原始单条消息超出本次时段')
    if not raw_fields(item):
        raise ChatRuleError('invalid_revision',items,matches)
    if item.get('msg_type') == 'merge_forward' and not item['deleted']:
        # Only a direct, platform-linked constituent belongs to this forwarded copy.
        # Never follow its original chat or turn a constituent into a timeline entry.
        by_upper = {}
        for row in items:
            if isinstance(row,dict) and row not in matches and row.get('upper_message_id'):
                by_upper.setdefault(row['upper_message_id'],[]).append(row)
        def extract_forwarded(parent_id,seen_ids):
            children = []
            for row in by_upper.get(parent_id,[]):
                cid = row.get('message_id')
                if cid and cid in seen_ids:
                    continue
                next_seen = seen_ids | ({cid} if cid else set())
                deleted_child = row.get('deleted') is True
                child_type = row.get('msg_type') or row.get('message_type')
                child = {'type':child_type,'deleted':deleted_child}
                if cid:
                    child['messageId'] = cid
                if row.get('create_time') is not None:
                    child['create_time'] = row['create_time']
                    try:
                        child['createdAt'] = parse_time(row['create_time']).isoformat()
                    except Exception:
                        pass
                sender = row.get('sender')
                if isinstance(sender,dict):
                    safe_sender = {k:sender[k] for k in ('id','id_type','sender_type','name','open_id') if k in sender and sender[k] is not None}
                    if safe_sender:
                        child['sender'] = safe_sender
                if not deleted_child:
                    nested = extract_forwarded(cid,next_seen) if cid and child_type == 'merge_forward' else []
                    if nested:
                        child['forwardedMessages'] = nested
                    content_val = message_content(row)
                    child['content'] = content_val
                    if isinstance(content_val,str):
                        child['text'] = content_val
                children.append(child)
            return children
        children = extract_forwarded(message_id,{message_id})
        if children:
            item = {**item,'forwardedMessages':children}
    return item

def raw_fields(row):
    return (all(re.fullmatch(r'[0-9]{13}', str(row.get(key,''))) for key in ('create_time','update_time'))
            and int(row['update_time']) >= int(row['create_time'])
            and all(isinstance(row.get(flag), bool) for flag in ('updated','deleted'))
            and (row.get('deleted') or row.get('msg_type',row.get('message_type')) != 'text' or message_content(row) is not None))

def extract_mentions(row):
    mentions = row.get('mentions')
    if not isinstance(mentions,list):
        return []
    result = []
    for item in mentions:
        if not isinstance(item,dict):
            continue
        raw_id = item.get('id')
        uid = raw_id.get('open_id') or raw_id.get('user_id') if isinstance(raw_id,dict) else raw_id if isinstance(raw_id,str) else item.get('open_id')
        name = item.get('name') or item.get('user_name') or ''
        key = item.get('key') or ''
        entry = {}
        if isinstance(uid,str) and uid:
            entry['id'] = uid
            if uid.startswith('ou_'):
                entry['openId'] = uid
        if isinstance(name,str) and name:
            entry['name'] = name
        if isinstance(key,str) and key:
            entry['key'] = key
        if entry:
            result.append(entry)
    return result

def resolve_mentions(text,row):
    if not isinstance(text,str) or not text:
        return text
    for m in extract_mentions(row):
        key = m.get('key')
        name = m.get('name')
        if key and name and key in text:
            text = text.replace(key,'@'+name.lstrip('@'))
    return text

def _render_post_body(post_obj):
    if not isinstance(post_obj,dict):
        return None
    if 'content' not in post_obj and 'title' not in post_obj:
        if isinstance(post_obj.get('post'),dict):
            return _render_post_body(post_obj['post'])
        for locale in ('zh_cn','en_us','ja_jp'):
            if isinstance(post_obj.get(locale),dict):
                return _render_post_body(post_obj[locale])
        first_dict = next((v for v in post_obj.values() if isinstance(v,dict) and ('content' in v or 'title' in v)),None)
        if first_dict:
            return _render_post_body(first_dict)
        return None
    lines = []
    title = post_obj.get('title')
    if isinstance(title,str) and title.strip():
        lines.append(title.strip())
    paragraphs = post_obj.get('content')
    if isinstance(paragraphs,list):
        for para in paragraphs:
            elems = para if isinstance(para,list) else [para] if isinstance(para,dict) else []
            parts = []
            for elem in elems:
                if not isinstance(elem,dict):
                    continue
                tag = elem.get('tag')
                if tag in ('text','md','code_block'):
                    parts.append(str(elem.get('text','')))
                elif tag == 'a':
                    label = str(elem.get('text') or '').strip()
                    href = str(elem.get('href') or '').strip()
                    if href and label and label != href:
                        parts.append(f'{label} ({href})')
                    elif href or label:
                        parts.append(href or label)
                elif tag == 'at':
                    uname = elem.get('user_name') or elem.get('name') or elem.get('text') or elem.get('user_id') or ''
                    uname = str(uname).strip()
                    if uname.startswith('@_'):
                        parts.append(uname)
                    elif uname:
                        parts.append('@'+uname.lstrip('@'))
                elif tag == 'img':
                    parts.append('[图片]')
                elif tag == 'media':
                    parts.append('[媒体]')
                elif tag == 'emotion':
                    parts.append(f"[{elem.get('emoji_type','表情')}]")
                elif tag == 'hr':
                    parts.append('---')
                elif isinstance(elem.get('text'),str):
                    parts.append(elem['text'])
            joined = ''.join(parts).strip()
            if joined:
                lines.append(joined)
    return '\n'.join(lines)

def _render_interactive_card(card_obj):
    if not isinstance(card_obj,dict):
        return None
    lines = []
    def add_line(val):
        if isinstance(val,str):
            s = val.strip()
            if s and (not lines or lines[-1] != s):
                lines.append(s)
        elif isinstance(val,dict):
            if isinstance(val.get('content'),str):
                add_line(val['content'])
            elif isinstance(val.get('text'),str):
                add_line(val['text'])
    header = card_obj.get('header')
    if isinstance(header,dict):
        add_line(header.get('title'))
        add_line(header.get('subtitle'))
    if 'title' in card_obj:
        add_line(card_obj.get('title'))
    def walk_elements(node):
        if isinstance(node,list):
            if node and all(isinstance(e,dict) and e.get('tag') in ('text','a','at','md','img') and 'elements' not in e for e in node):
                row_parts = []
                for e in node:
                    tag = e.get('tag')
                    if tag in ('text','md'):
                        row_parts.append(str(e.get('text') or e.get('content') or ''))
                    elif tag == 'a':
                        label = str(e.get('text') or '').strip()
                        href = str(e.get('href') or e.get('url') or '').strip()
                        row_parts.append(f'{label} ({href})' if href and label and label != href else (href or label))
                    elif tag == 'at':
                        u = str(e.get('user_name') or e.get('name') or e.get('user_id') or '').strip()
                        row_parts.append(u if u.startswith('@_') else ('@'+u.lstrip('@') if u else ''))
                if ''.join(row_parts).strip():
                    add_line(''.join(row_parts))
                return
            for child in node:
                walk_elements(child)
            return
        if not isinstance(node,dict):
            return
        tag = node.get('tag')
        if tag in ('markdown','lark_md','plain_text'):
            add_line(node.get('content') if 'content' in node else node.get('text'))
            return
        if tag == 'a':
            label = str(node.get('text') or '').strip()
            href = str(node.get('href') or node.get('url') or '').strip()
            add_line(f'{label} ({href})' if href and label and label != href else (href or label))
            return
        if tag == 'div':
            if 'text' in node:
                walk_elements(node['text']) if isinstance(node['text'],dict) and node['text'].get('tag') else add_line(node['text'])
            for field in node.get('fields') or []:
                if isinstance(field,dict) and 'text' in field:
                    walk_elements(field['text']) if isinstance(field['text'],dict) and field['text'].get('tag') else add_line(field['text'])
            return
        if tag == 'button':
            btn_label = node.get('text')
            txt = btn_label.get('content','') if isinstance(btn_label,dict) else btn_label if isinstance(btn_label,str) else ''
            url = node.get('url') if isinstance(node.get('url'),str) else ''
            if txt.strip():
                add_line(f"{txt.strip()} ({url.strip()})" if url.strip() else txt.strip())
            return
        for key in ('header','elements','columns','actions','body'):
            if key in node:
                if key == 'header' and isinstance(node['header'],dict):
                    add_line(node['header'].get('title'))
                    add_line(node['header'].get('subtitle'))
                else:
                    walk_elements(node[key])
    if isinstance(card_obj.get('body'),dict) and 'elements' in card_obj['body']:
        walk_elements(card_obj['body']['elements'])
    if 'elements' in card_obj:
        walk_elements(card_obj['elements'])
    return '\n'.join(lines) if lines else '[卡片消息]'

def message_content(row):
    body = row.get('body')
    value = body.get('content',row.get('content')) if isinstance(body,dict) else row.get('content')
    kind = row.get('msg_type',row.get('message_type'))
    if kind == 'sticker' and not row.get('deleted'):
        return '[表情包]'
    parsed = value if isinstance(value,dict) else None
    if isinstance(value,str):
        try:
            candidate = json.loads(value)
            if isinstance(candidate,dict):
                parsed = candidate
        except ValueError:
            parsed = None
    if kind == 'text':
        if isinstance(parsed,dict) and isinstance(parsed.get('text'),str):
            return resolve_mentions(parsed['text'],row)
        return resolve_mentions(value,row) if isinstance(value,str) else value
    if kind == 'post' and isinstance(parsed,dict):
        rendered = _render_post_body(parsed)
        if rendered is not None:
            return resolve_mentions(rendered,row)
    if kind == 'interactive' and isinstance(parsed,dict):
        rendered = _render_interactive_card(parsed)
        if rendered is not None:
            return resolve_mentions(rendered,row)
    return resolve_mentions(value,row) if isinstance(value,str) else value

def revision_key(row):
    return (row.get('update_time'),row.get('deleted'),row.get('updated'),message_content(row))

def message_candidates(source, window, cwd, native, companion, known, check_time, errors):
    candidates = {}
    for row in native:
        if row.get('upper_message_id'): continue
        identifier = row.get('message_id')
        if row.get('chat_id') not in (None,source['chatId']):
            raise ValueError('原始列表含其他群的消息')
        if not identifier: continue
        # A missing list timestamp is one of the reasons to read the native single.
        # The single must prove this chat and the exact half-open time before it can be used.
        stamp = row.get('create_time')
        if stamp:
            try:
                if not inside(stamp,window): continue
            except (TypeError, ValueError, OverflowError, AttributeError):
                pass
        candidates.setdefault(identifier,[]).append(row)
    extra = {}
    for row in companion:
        if not row.get('upper_message_id') and row.get('chat_id') in (None,source['chatId']) and row.get('message_id') and check_time(row):
            extra[row['message_id']] = row
    prior = {hint['id']: hint for hint in known if check_time({'create_time':hint['createdAt']})}
    selected = []
    for identifier in sorted(set(candidates) | set(extra) | set(prior)):
        observations = candidates.get(identifier,[])
        helper = extra.get(identifier,{})
        row = observations[0] if observations else {}
        hint = prior.get(identifier,{})
        current_text = message_content(row)
        current_text = current_text if isinstance(current_text,str) else dump(current_text) if current_text is not None else ''
        digest = sha(current_text.encode())
        conflicting = any(revision_key(entry) != revision_key(row) for entry in observations[1:])
        if hint:
            previous = hint.get('revision')
            listed = str(row.get('update_time',''))
            if (hint.get('uncertain') or not previous or (hint.get('deleted') and not row.get('deleted')) or
                (listed.isdecimal() and previous and int(listed) < int(previous)) or
                (str(previous) == listed and hint.get('digest') != digest)):
                conflicting = True
        if helper.get('deleted') is True and not row.get('deleted'):
            conflicting = True
        method = 'list'
        rule_error = None
        if not raw_fields(row) or conflicting or row.get('msg_type') == 'merge_forward':
            try:
                row = raw_chat_message(source,identifier,window,cwd)
                method = 'message'
            except MessageOutsideScope:
                if not (row.get('chat_id') == source['chatId'] and re.fullmatch(r'[0-9]{13}',str(row.get('create_time','')))
                        and inside(row['create_time'],window)):
                    errors.append('原始单条消息与获准群聊或时段不符，已排除')
                    continue
                # The list proves this local occurrence. Do not retain any fields
                # from the single response pointing at another chat or time.
                rule_error = {'rule':'scope_conflict'}
                method = 'unverified'
            except ChatRuleError as error:
                rule_error = error.detail
                method = 'unverified'
            except CliReadError as error:
                platform = error.safe_error
                category = platform.get('type')
                if category == 'network':
                    rule = 'lookup_timeout' if platform.get('subtype') == 'timeout' else 'lookup_network'
                else:
                    rule = 'lookup_failed'
                rule_error = {'rule':rule}
                if isinstance(platform.get('exit'),int):
                    rule_error['cliExit'] = platform['exit']
                if isinstance(platform.get('code'),int):
                    rule_error['platformCode'] = platform['code']
                method = 'unverified'
            except subprocess.TimeoutExpired as error:
                rule_error = {'rule':'lookup_timeout','timeoutSeconds':int(error.timeout)}
                method = 'unverified'
            except (RuntimeError,ValueError,TypeError,KeyError,OverflowError):
                errors.append('原始消息修订待核：'+identifier)
                method = 'unverified'
        if not raw_fields(row):
            method = 'unverified'
        stamp = row.get('create_time') or helper.get('create_time') or hint.get('createdAt')
        if not stamp:
            errors.append('消息时间无法核对：'+identifier)
            continue
        if not check_time({'create_time':stamp}): continue
        deleted = row.get('deleted') is True or any(entry.get('deleted') is True for entry in observations)
        uncertain = method == 'unverified' and not deleted
        value = {**row, 'message_id':identifier, 'create_time':stamp, 'content':message_content(row),
                 'revisionSource':method, 'revisionUncertain':uncertain, 'deleted':deleted}
        if method != 'unverified': value['revisionReadAt'] = now()
        if isinstance(row.get('sender'),dict) and isinstance(helper.get('sender'),dict):
            if row['sender'].get('id') == helper['sender'].get('id'):
                value['sender'] = {**helper['sender'],**row['sender']}
        for key in ('thread_id','parent_id','message_app_link','mentions'):
            if not value.get(key) and helper.get(key): value[key]=helper[key]
        if not deleted and not uncertain and value.get('mentions') and isinstance(value.get('content'),str):
            value['content'] = resolve_mentions(value['content'],value)
        if deleted or uncertain:
            value.pop('forwardedMessages',None)
            value.pop('body',None)
            value['content'] = None
            value['resources'] = []
        elif helper.get('resources') and message_resource_keys(value) == message_resource_keys(helper):
            value['resources'] = helper['resources']
        if rule_error:
            value['revisionIssue'] = rule_error
            errors.append('单条消息已跳过：'+identifier)
        elif uncertain and '原始消息修订待核：'+identifier not in errors:
            errors.append('原始消息修订待核：'+identifier)
        selected.append(value)
    return sorted(selected,key=lambda row:(parse_time(row['create_time']),row['message_id']))

def chat(source,window,cwd,parts=None,staging_root=None,thread_ids=(),known_messages=(),target_message=None):
    wanted_attachments=parts is None or 'attachments' in parts
    errors=[];pagination_complete=True
    messages,raw,native,native_pages=[],[],[],[]
    downloads=wanted_attachments
    if not target_message:
        args,downloads=message_args(['im','+chat-messages-list'],cwd,['--chat-id',source['chatId'],'--start',window['start'],'--end',window['end']])
        if not wanted_attachments:args=[arg for arg in args if arg!='--download-resources'];downloads=False
        try:messages,raw=pages(args,cwd,'messages')
        except PageReadError as error:
            if not error.raw:raise
            messages,raw=error.items,error.raw;errors.append(str(error));pagination_complete=False
        try:native,native_pages=raw_chat_pages(source,window,cwd)
        except PageReadError as error:
            if not error.raw:raise
            native,native_pages=error.items,error.raw;errors.append(str(error));pagination_complete=False
    else:
        known_messages=[target_message]
        thread_ids=()
    def bounded(message):
        try:return inside(message['create_time'],window)
        except (KeyError,ValueError,TypeError,OverflowError,AttributeError):
            errors.append('消息时间无法核对');return False
    native=[row for row in native if not row.get('upper_message_id')]
    messages=[message for message in messages if not message.get('upper_message_id') and bounded(message)]
    thread_pages=[];roots={message['thread_id'] for message in [*messages,*native] if message.get('thread_id') and bounded(message)}
    threads=roots|set(thread_ids)
    thread_downloads=True
    for thread in sorted(threads):
        try:
            thread_args,supported=message_args(['im','+threads-messages-list'],cwd,['--thread',thread])
            # Threads can straddle either boundary. Fetch files only after the original
            # message identifies its chat and precise sending time inside this window.
            thread_args=[arg for arg in thread_args if arg!='--download-resources']
            thread_downloads=thread_downloads and supported
            if not wanted_attachments:thread_args=[arg for arg in thread_args if arg!='--download-resources'];thread_downloads=False
            replies,reply_pages=pages(thread_args,cwd,'messages')
            messages.extend(replies);thread_pages.extend(reply_pages)
        except PageReadError as error:
            messages.extend(error.items);thread_pages.extend(error.raw);errors.append(str(error));pagination_complete=False
        except Exception:
            errors.append('话题回复读取失败');pagination_complete=False;thread_downloads=False
    selected=message_candidates(source,window,cwd,native,messages,known_messages,bounded,errors)
    for message in selected:
        if wanted_attachments and not message.get('resources') and message_resource_keys(message):
            try:message['resources']=read_reply_resources(message,pathlib.Path(cwd))
            except Exception:errors.append('群消息附件读取失败：'+message['message_id'])
    unknown=[row for row in native if not row.get('message_id') and bounded(row)]
    if unknown or any('消息时间无法核对' in reason or '原始单条消息与获准' in reason for reason in errors):
        pagination_complete=False
    if unknown:errors.append('部分消息缺少可靠平台编号，单列原始记录')
    attachment_complete=downloads and thread_downloads and pagination_complete
    if wanted_attachments and (not downloads or not thread_downloads):errors.append('当前 CLI 不支持全部消息及回复的资源自动下载；附件覆盖存在缺口')
    elif not pagination_complete:errors.append('消息分页未完成；附件覆盖存在缺口')
    assets={};media=[];attachments=[];blocks=[];people_map={}
    def record_chat_person(uid,name):
        if isinstance(uid,str) and re.fullmatch(r'ou_[A-Za-z0-9_-]+',uid):
            bucket=people_map.setdefault(uid,set())
            if isinstance(name,str) and name.strip():bucket.add(name.strip())
    for m in selected:
        content=m.get('content');text='' if content is None else content if isinstance(content,str) else dump(content)
        message_type=m.get('msg_type') or m.get('message_type')
        sender=m.get('sender')
        if isinstance(sender,dict):
            sid=sender.get('open_id') or sender.get('id') or (sender.get('sender_id') or {}).get('open_id')
            record_chat_person(sid,sender.get('name'))
        mentions_list=extract_mentions(m)
        for ment in mentions_list:
            record_chat_person(ment.get('openId') or ment.get('id'),ment.get('name'))
        block={'id':m['message_id'],'type':'message','heading':str(m.get('create_time',''))+' '+(m.get('sender',{}).get('name') or '未知发言人'),'text':text,'messageId':m['message_id'],'messageType':message_type,'sender':sender,'createdAt':m.get('create_time'),'updatedAt':m.get('update_time'),'threadId':m.get('thread_id'),'parentId':m.get('parent_id'),'edited':m.get('updated'),'deleted':m.get('deleted',False),'revisionSource':m.get('revisionSource'),'revisionReadAt':m.get('revisionReadAt'),'revisionUncertain':m.get('revisionUncertain'),'url':m.get('message_app_link')}
        if mentions_list:
            block['mentions']=mentions_list
        if message_type=='sticker':
            block['decorative']=True
        blocks.append(block)
        if m.get('forwardedMessages'):
            blocks[-1]['forwardedMessages']=m['forwardedMessages']
        if m.get('deleted') is True or m.get('revisionUncertain'):
            continue
        if downloads and message_type in ('image','file','audio','video','media') and not m.get('resources'):
            errors.append('附件消息未返回可下载资源：'+m['message_id']);attachment_complete=False
        for i,r in enumerate(m.get('resources') or []):
            if not isinstance(r,dict) or r.get('error') or not r.get('local_path'):errors.append('消息附件未读取：'+m['message_id']);attachment_complete=False;continue
            try:
                saved=stage_chat_attachment(r,cwd,staging_root,assets) if staging_root else attach(resource(r['local_path'],cwd),pathlib.Path(r['local_path']).name,assets)
                item={'id':m['message_id']+'-resource-'+str(i),'messageId':m['message_id'],**saved}
                if message_type=='sticker':
                    item['decorative']=True
                    item['messageType']='sticker'
                (media if item['mime'].startswith('image/') else attachments).append(item)
            except (RuntimeError,OSError,TypeError,ValueError) as error:
                reason=str(error) if isinstance(error,RuntimeError) else '无法读取或写入附件文件'
                errors.append(f"消息附件保存失败：{m['message_id']}（{reason}）");attachment_complete=False
    for index,row in enumerate(unknown):
        content = None if row.get('deleted') else message_content(row)
        blocks.append({'id':'unidentified-'+str(index+1),'type':'message','messageId':None,'createdAt':row['create_time'],
                       'text':content if isinstance(content,str) else dump(content) if content is not None else '',
                       'messageType':row.get('msg_type'),'deleted':row.get('deleted') is True})
    selected_by_id={row['message_id']:row for row in selected}
    def bounded_pages(records,key):
        def within(row):
            return (not row.get('upper_message_id') and row.get('chat_id') in (None,source['chatId']) and
                    row.get('message_id') in selected_by_id and bounded(row))
        def receipt(row):
            final=selected_by_id[row['message_id']]
            if not final['deleted'] and not final['revisionUncertain'] and message_content(row)==final['content']:
                return row
            # Retain the fields the platform actually returned, including original
            # precision, even when a later single-message check replaced the body.
            kept={k:row[k] for k in ('message_id','chat_id','create_time','update_time','updated','deleted','msg_type','message_type') if k in row}
            content=message_content(row)
            if content is not None:kept['contentDigest']=sha((content if isinstance(content,str) else dump(content)).encode())
            return kept
        return [{'args':record['args'],'data':{**record['data'],key:[receipt(row) for row in record['data'][key] if within(row)]},
                 'receivedMessages':len(record['data'][key]),'timeWindow':window} for record in records]
    page_records=bounded_pages(raw,'messages');reply_records=bounded_pages(thread_pages,'messages')
    original={'messages':selected,'pageResults':page_records,'threadPageResults':reply_records,'nativePageResults':bounded_pages(native_pages,'items'),
              'window':window,'pagination':{'pages':len(native_pages),'threadPages':len(thread_pages),'complete':pagination_complete,'hasMore':False if pagination_complete else None,'timeWindow':window,'threadTimeFilter':'local'}}
    chat_people=[{'openId':uid,'aliases':sorted(names)} for uid,names in people_map.items()]
    n={'source':{'title':source['title'],'coverage':{'messages':len(selected),'pages':len(raw),'threads':len(threads),'complete':not errors,'warnings':errors,'paginationComplete':pagination_complete,'media':{'total':len(media),'saved':len(media),'totalKnown':attachment_complete},'attachments':len(attachments),'attachmentsCoverage':{'complete':attachment_complete,'automaticDownload':downloads and thread_downloads,'totalKnown':attachment_complete,'window':window}}},'blocks':blocks,'media':media,'attachments':attachments,'comments':[],'components':[],'people':chat_people,'original':original}
    coverage=n['source']['coverage']
    coverage['unidentifiedMessages']=len(unknown)
    coverage['messageIssues']=[{'messageId':row['message_id'],'createdAt':parse_time(row['create_time']).isoformat(),
                                **row['revisionIssue']} for row in selected if row.get('revisionIssue')]
    if target_message:
        original['singleMessageId']=target_message['id']
        original['pagination']['complete']=False
        coverage['targetMessageId']=target_message['id']
    if not wanted_attachments:n['source']['coverage']['attachmentsCoverage']={'requested':False}
    return n,assets
def configured_minute(source):
    parsed=urllib.parse.urlparse(source.get('url',''))
    match=re.fullmatch(r'/minutes/([a-zA-Z0-9]+)/?',parsed.path)
    explicit=source.get('minuteToken')
    if explicit and (not isinstance(explicit,str) or not re.fullmatch(r'[a-zA-Z0-9]+',explicit)):raise RuntimeError('配置妙记标识无效')
    from lark_identity import is_lark_host
    from_url=match.group(1) if match and parsed.scheme=='https' and is_lark_host(parsed.hostname) else None
    if explicit and from_url and explicit!=from_url:raise RuntimeError('配置妙记标识与配置 URL 不一致')
    minute=explicit or from_url
    if not minute:raise RuntimeError('配置缺少有效妙记标识')
    return minute
def transcript_resource(path,cwd,output_dir):
    if not isinstance(path,str) or not path:raise RuntimeError('逐字稿文件路径缺失')
    candidate=pathlib.Path(path);candidate=candidate if candidate.is_absolute() else pathlib.Path(cwd)/candidate
    candidate=candidate.resolve();root=(pathlib.Path(cwd)/output_dir).resolve()
    if not candidate.is_relative_to(root) or not root.is_relative_to(pathlib.Path(cwd).resolve()):raise RuntimeError('逐字稿文件路径不在本次产物目录')
    if not candidate.is_file():raise RuntimeError('逐字稿文件不存在或不是普通文件')
    if candidate.stat().st_size>20*1024*1024:raise RuntimeError('逐字稿超过试点归档容量')
    return candidate.read_bytes()
def meeting(source,window,cwd):
    metadata_flags=command_flags(['vc','meeting','get'],cwd)
    if not {'--params','--jq','--format'}.issubset(metadata_flags):raise RuntimeError('当前 CLI 不支持会议安全元数据读取')
    params={'meeting_id':source['meetingId'],'query_mode':0,'with_participants':False}
    result=cli_result(['vc','meeting','get','--params',dump(params),'--jq','.data.meeting | {id, start_time, end_time}'],cwd,projected=True)
    metadata=result['data']
    if set(metadata)!={'id','start_time','end_time'} or metadata.get('id')!=source['meetingId']:raise RuntimeError('会议安全元数据或 ID 与配置不一致')
    start=parse_time(metadata['start_time']);end=parse_time(metadata['end_time'])
    if not inside(start.isoformat(),window) or end<start or end>parse_time(window['end']):raise RuntimeError('会议不在试点时间范围内')
    notes_flags=command_flags(['vc','+notes'],cwd)
    if {'--minute-tokens','--output-dir','--format'}.issubset(notes_flags):
        minute=configured_minute(source);output_dir='artifacts'
        notes=cli_result(['vc','+notes','--minute-tokens',minute,'--output-dir',output_dir],cwd)
        rows=notes['data'].get('notes')
        if not isinstance(rows,list) or len(rows)!=1 or not isinstance(rows[0],dict) or rows[0].get('minute_token')!=minute:raise RuntimeError('妙记结果未返回唯一配置来源')
        if notes['data'].get('has_more') not in (None,False):raise RuntimeError('妙记产物结果未完成；不发布不完整逐字稿')
        artifacts=rows[0].get('artifacts')
        if not isinstance(artifacts,dict):raise RuntimeError('妙记产物结构无效')
        content=transcript_resource(artifacts.get('transcript_file'),cwd,output_dir)
        text=content.decode('utf-8')
        if not text.strip():raise RuntimeError('会议没有可读取的逐字稿；不把 AI 总结当原始记录')
        paragraphs=[paragraph for paragraph in re.split(r'\n\s*\n',text) if paragraph.strip()]
        blocks=[{'id':'transcript-'+str(index+1),'type':'transcript','heading':source['title'],'text':paragraph} for index,paragraph in enumerate(paragraphs)]
        original={'meeting':metadata,'metadataResult':result['response'],'minutesResult':notes['response'],'requests':[result['request'],notes['request']],'transcript':text,'transcriptFile':{'bytes':len(content),'sha256':sha(content),'encoding':'utf-8'},'pagination':{'mode':'single-source artifact file','sourceResults':1,'cursorReturned':False,'window':window}}
        coverage={'complete':True,'transcript':True,'transcriptBytes':len(content),'transcriptSha256':sha(content),'attachments':0,'media':'本试点保存文字记录，未下载会议音视频','aiSummaryReturned':artifacts.get('summary') is not None,'compatibilityPath':'vc-notes'}
        return {'source':{'title':source['title'],'publishedAt':start.isoformat(),'coverage':coverage},'blocks':blocks,'media':[],'attachments':[],'comments':[],'people':[],'components':[],'original':original,'derived':{'provider':'Feishu','summary':artifacts.get('summary'),'todos':artifacts.get('todos'),'chapters':artifacts.get('chapters')}},{}
    if '--meeting-ids' not in command_flags(['vc','+detail'],cwd):raise RuntimeError('当前 CLI 没有受支持的会议逐字稿读取路径')
    normalized,assets=meeting_detail(source,window,cwd)
    normalized['original']['metadataResult']=result['response']
    normalized['source']['coverage']['compatibilityPath']='vc-detail'
    return normalized,assets
def meeting_detail(source,window,cwd):
    data=call(['vc','+detail','--meeting-ids',source['meetingId']],cwd);items=data.get('meetings') or []
    if len(items)!=1 or not inside(items[0].get('start_time',''),window):raise RuntimeError('会议不在试点时间范围内')
    detail=items[0];minute=configured_minute(source)
    if detail.get('id',detail.get('meeting_id',source['meetingId']))!=source['meetingId']:raise RuntimeError('会议 ID 与配置不一致')
    if detail.get('minute_token') and detail['minute_token']!=minute:raise RuntimeError('会议妙记标识与配置不一致')
    raw={'meeting':{key:value for key,value in detail.items() if key not in ('password','meeting_password','meeting_url','join_url')}};text='';artifacts={}
    if detail.get('note_id'):
        note=call(['note','+detail','--note-id',detail['note_id']],cwd);raw['note']=note
        item=note.get('note',note)
        if item.get('note_display_type')=='unified':
            result=call(['note','+transcript','--note-id',detail['note_id']],cwd);raw['transcriptResult']=result
            path=result.get('transcript_file') or result.get('saved_path')
            if path:text=resource(path,cwd).decode('utf8')
            elif isinstance(result.get('transcript'),str):text=result['transcript']
            else:raise RuntimeError('统一纪要逐字稿输出未识别')
        elif item.get('verbatim_doc_token'):
            transcript=call(['docs','+fetch','--doc',item['verbatim_doc_token'],'--doc-format','markdown'],cwd);text=transcript['document']['content'];raw['transcriptDocument']=transcript
    if not text:
        result=call(['minutes','+detail','--minute-tokens',minute,'--transcript','--summary','--todo','--chapter'],cwd)
        raw['minutes']=result;rows=result.get('minutes') or []
        if len(rows)!=1:raise RuntimeError('妙记读取未返回唯一结果')
        artifacts=rows[0].get('artifacts') or {};path=artifacts.get('transcript_file')
        if path:text=resource(path,cwd).decode('utf8')
    if not text.strip():raise RuntimeError('会议没有可读取的逐字稿；不把 AI 总结当原始记录')
    paragraphs=[p for p in re.split(r'\n\s*\n',text) if p.strip()]
    blocks=[{'id':'transcript-'+str(i+1),'type':'transcript','heading':detail.get('topic',source['title']),'text':p} for i,p in enumerate(paragraphs)]
    return {'source':{'title':source['title'],'publishedAt':parse_time(detail['start_time']).isoformat(),'coverage':{'complete':True,'transcript':True,'media':'本试点保存文字记录，未下载会议音视频'}},'blocks':blocks,'media':[],'attachments':[],'comments':[],'people':[],'components':[],'original':{**raw,'transcript':text},'derived':{'provider':'Feishu','summary':artifacts.get('summary'),'todos':artifacts.get('todos'),'chapters':artifacts.get('chapters')}},{}
def document(source,window,cwd):
    result=capture({'id':source['key'],'kind':'document','title':source['title'],'url':source['url'],'dataRoot':str(cwd)})
    n=result['normalized'];assets={}
    for m in n.get('media',[]):
        if m.get('asset'):assets[m['asset']]=resource('raw/assets/'+m['asset'],cwd)
    coverage=n['source'].setdefault('coverage',{})
    coverage['complete']=coverage_complete(coverage)
    return n,assets
def coverage_complete(coverage,refresh=False):
    media=coverage.get('media',{})
    return not ((not refresh and coverage.get('complete') is False) or coverage.get('unread') or coverage.get('incompleteTables') or coverage.get('warnings') or coverage.get('commentsRead',{}).get('complete') is False or media.get('saved',0)<media.get('total',0) or coverage.get('scopeReviewRequired') or coverage.get('futureWindowPending'))
def stable(value):
    volatile={'capturedAt','captured_at','supplementedAt','local_path','transcript_file','saved_path','page_token'}
    if isinstance(value,dict):return {k:stable(v) for k,v in value.items() if k not in volatile}
    if isinstance(value,list):
        values=[stable(item) for item in value]
        for index,item in enumerate(values[:-1]):
            if item=='--page-token':values[index+1]='<pagination-cursor>'
        return values
    return value
def publish(outbox,payload):
    raw=dump(payload).encode();bundle_id=sha(raw)
    if len(raw)>28*1024*1024:raise RuntimeError('本次资料超过试点归档容量')
    folder=outbox/'bundles'/bundle_id;folder.mkdir(parents=True,exist_ok=True)
    parts=[raw[i:i+384000] for i in range(0,len(raw),384000)]
    for i,part in enumerate(parts):atomic(folder/f'part-{i}.txt',base64.b64encode(part))
    atomic(folder/'manifest.json',dump({'id':bundle_id,'bytes':len(raw),'parts':len(parts)}))
    return bundle_id
def collect(config,workspace):
    if len(config.get('sources',[]))!=3 or {s['kind'] for s in config['sources']}!={'document','chat','meeting'}:raise RuntimeError('试点须配置文档、群聊、会议各一项')
    window=config['window']
    if parse_time(window['end'])-parse_time(window['start'])!=datetime.timedelta(days=7):raise RuntimeError('试点须为固定七天时间范围')
    workspace=pathlib.Path(workspace).resolve();outbox=workspace/'archive'/'outbox';outbox.mkdir(parents=True,exist_ok=True)
    lock=open(workspace/'archive'/'collector.lock','a')
    try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:return {'status':'already-running'}
    state_file=workspace/'archive'/'collector-state.json'
    state=json.loads(state_file.read_text()) if state_file.exists() else {'entries':[],'sources':{}}
    version=cli_version()
    for source in config['sources']:
        key=source['key'];old=state['sources'].get(key,{})
        COMMANDS.clear()
        try:
            with tempfile.TemporaryDirectory(prefix='luli-capture-') as tmp:
                n,assets={'document':document,'chat':chat,'meeting':meeting}[source['kind']](source,window,pathlib.Path(tmp))
                fingerprint=sha(dump(stable({'normalized':n,'assets':sorted(assets),'window':window})).encode())
                if fingerprint==old.get('fingerprint'):
                    state['sources'][key]={**{field:value for field,value in old.items() if field not in ('error','safeError','commands')},'status':'unchanged','checkedAt':now(),'blocks':len(n['blocks']),'assets':len(assets),'coverage':n['source'].get('coverage',{})}
                else:
                    payload={'schemaVersion':1,'collectorId':config['collectorId'],'sourceKey':key,'kind':source['kind'],'window':window,'capturedAt':now(),'normalized':n,'assets':[{'name':name,'base64':base64.b64encode(data).decode()} for name,data in sorted(assets.items())]}
                    bundle=publish(outbox,payload);state['entries'].append({'id':bundle,'sourceKey':key,'capturedAt':payload['capturedAt']})
                    state['sources'][key]={'status':'saved','bundleId':bundle,'fingerprint':fingerprint,'checkedAt':now(),'blocks':len(n['blocks']),'assets':len(assets),'coverage':n['source'].get('coverage',{})}
        except Exception as e:
            message=str(e) if isinstance(e,RuntimeError) else '采集失败（'+type(e).__name__+'）'
            state['sources'][key]={**{field:value for field,value in old.items() if field not in ('error','safeError','commands')},'status':'failed','checkedAt':now(),'error':message[:300],'coverage':{**old.get('coverage',{}),'complete':False,'missingWindow':window}}
            safe=getattr(e,'safe_error',None)
            if safe:state['sources'][key]['safeError']=safe
            if source['kind']=='chat':
                state['sources'][key]['coverage']['attachmentsCoverage']={'complete':False,'automaticDownloadSupported':'--download-resources' in HELP_CACHE.get(('im','+chat-messages-list'),set()),'totalKnown':False,'reason':'来源读取失败，未保存附件；不支持资源自动下载时仍有覆盖缺口','window':window}
        state['sources'][key]['commands']=list(COMMANDS)
        state['sources'][key]['cliVersion']=version
        atomic(state_file,dump(state))
        entries=state['entries']
        for i in range(0,len(entries),100):atomic(outbox/f'index-{i//100}.json',dump(entries[i:i+100]))
        atomic(outbox/'catalog.json',dump({'schemaVersion':1,'collectorId':config['collectorId'],'pages':(len(entries)+99)//100,'updatedAt':now(),'sources':[{'sourceKey':k,**v} for k,v in state['sources'].items()]}))
    result={'status':'partial' if any(v['status']=='failed' or not coverage_complete(v.get('coverage',{})) for v in state['sources'].values()) else 'complete','bundles':len(state['entries']),'sources':[{'sourceKey':key,**{k:v for k,v in row.items() if k not in ('fingerprint','coverage')}} for key,row in state['sources'].items()]}
    lock.close();return result
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--config',required=True);p.add_argument('--workspace',default='.');p.add_argument('--export-outputs',action='store_true');a=p.parse_args()
    result=collect(json.loads(pathlib.Path(a.config).read_text()),a.workspace)
    if a.export_outputs and result['status']!='already-running':shutil.copytree(pathlib.Path(a.workspace)/'archive/outbox',pathlib.Path(a.workspace)/'outputs/luli-archive',dirs_exist_ok=True)
    print(dump(result));sys.exit(1 if result['status']=='partial' else 0)
