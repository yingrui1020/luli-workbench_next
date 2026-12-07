"""Return the account ID namespace, never credentials or the full auth status."""
import json,os,subprocess,re,hashlib,datetime

PUBLIC_LARK_DOMAINS=('feishu.cn','larkoffice.com','larksuite.com')
_DOMAIN_RE=re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$')

def default_tenant():
    raw=str(os.environ.get('LULI_LARK_TENANT') or 'default').strip().lower()
    return raw if re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}',raw) else 'default'

def lark_domains():
    raw=str(os.environ.get('LULI_LARK_DOMAINS') or '')
    seen=list(PUBLIC_LARK_DOMAINS)
    for part in re.split(r'[,\s]+',raw):
        item=part.strip().lower().lstrip('.')
        if item and _DOMAIN_RE.fullmatch(item) and item not in seen:
            seen.append(item)
    return tuple(seen)

def is_lark_host(hostname):
    host=str(hostname or '').strip().lower()
    return bool(host) and any(host==domain or host.endswith('.'+domain) for domain in lark_domains())

def context(tenant):
    from capture_source import LARK_BIN,ENV
    help_result=subprocess.run([LARK_BIN,'auth','status','--help'],env=ENV,capture_output=True,text=True,timeout=15)
    if help_result.returncode:raise RuntimeError('无法核对飞书身份查询能力')
    if not re.search(r'(?m)^\s*--json\b',help_result.stdout):
        # Older managed CLIs do not expose the application namespace. Source
        # reads still explicitly use --as user and validate their own responses.
        # Keep these appearances unresolved instead of inventing an account scope.
        return None
    result=subprocess.run([LARK_BIN,'auth','status','--json'],env=ENV,capture_output=True,text=True,timeout=15)
    try:status=json.loads(result.stdout)
    except ValueError:raise RuntimeError('无法核对采集账号标识范围') from None
    app=status.get('appId')
    if result.returncode or not isinstance(app,str) or not app or not status.get('identities',{}).get('user',{}).get('available'):raise RuntimeError('飞书用户身份不可用')
    return {'provider':'feishu','tenant':tenant,'scope':'lark-app:'+app}

def qualify_native_people(normalized,identity,call):
    """Freshly reread mentions before qualifying previously unscoped IDs."""
    from native_docx import current_graph,normalize_graph
    original=normalized.get('original',{});previous=original.get('nativeGraph')
    if not identity or not previous:return False
    document_id=previous.get('documentId') or previous.get('document',{}).get('document_id') or previous.get('rootId')
    if not document_id:raise RuntimeError('归档原生文档缺少身份，无法补核人员')
    graph=current_graph(document_id,call)
    encoded=lambda value:json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()
    if str(graph['revision'])!=str(previous['revision']) or encoded(graph['blocks'])!=encoded(previous['blocks']):raise RuntimeError('核对人员期间原生文档已变化，请先获取最新正文，未将旧标识绑定到当前账号范围')
    people=normalize_graph(normalized['source'],graph,original.get('xml',''))['people']
    for person in people:person['account']={**identity,'openId':person['openId'],'displayName':person['aliases'][0] if person['aliases'] else ''}
    normalized['people']=people;original['nativePeople']=people
    original['identityObservation']={'context':identity,'revision':graph['revision'],'verifiedGraphSha256':hashlib.sha256(encoded(graph['blocks'])).hexdigest(),'method':'fresh_native_graph_matches_archived_blocks','observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat()}
    return True
