"""Read one scoped account's avatar using the existing user search permission.

Only image bytes leave this helper. Credentials and CDN URLs never do.
"""
import base64,json,re,subprocess,sys,urllib.parse,urllib.request
from capture_source import LARK_BIN,ENV
from collect_archive import cli_result
from lark_identity import default_tenant

MAX_BYTES=256*1024
CDN_DOMAINS=('feishucdn.com','larksuitecdn.com','larkofficecdn.com')

class AvatarError(RuntimeError):
    def __init__(self,message,status=503):
        super().__init__(message);self.status=status

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

def image_mime(data):
    if data.startswith(b'\x89PNG\r\n\x1a\n'):return 'image/png'
    if data.startswith(b'\xff\xd8\xff'):return 'image/jpeg'
    if data[:6] in (b'GIF87a',b'GIF89a'):return 'image/gif'
    if data[:4]==b'RIFF' and data[8:12]==b'WEBP':return 'image/webp'
    raise AvatarError('飞书头像不是支持的图片格式',502)

def avatar_url(value,domains=CDN_DOMAINS):
    if not isinstance(value,str) or len(value)>8192:raise AvatarError('飞书头像地址无效',502)
    try:
        url=urllib.parse.urlsplit(value);host=url.hostname or ''
        valid=url.scheme=='https' and not url.username and not url.password and url.port in (None,443) and not url.fragment
    except ValueError:valid=False;host=''
    if not valid or not any(host==domain or host.endswith('.'+domain) for domain in domains):
        raise AvatarError('飞书头像地址不在允许的图片域名中',502)
    return value

def read_avatar(accounts,size='small'):
    if size not in ('small','large'):raise AvatarError('头像尺寸无效',400)
    if not isinstance(accounts,list) or not 1<=len(accounts)<=20:raise AvatarError('没有可读取头像的飞书账号',404)
    status=subprocess.run([LARK_BIN,'auth','status','--json'],env=ENV,capture_output=True,text=True,timeout=15)
    try:auth=json.loads(status.stdout)
    except ValueError:raise AvatarError('无法核对飞书应用身份') from None
    app=auth.get('appId')
    if status.returncode or not isinstance(app,str) or not re.fullmatch(r'cli_[a-zA-Z0-9]+',app):
        raise AvatarError('无法核对飞书应用身份')
    # This is the same tenant and application namespace issued by contact_directory.py.
    account=next((item for item in accounts if isinstance(item,dict) and item.get('provider')=='feishu'
        and item.get('tenant')==default_tenant() and item.get('scope')=='lark-app:'+app
        and isinstance(item.get('openId'),str) and re.fullmatch(r'ou_[a-zA-Z0-9_-]{1,197}',item['openId'])),None)
    if not account:raise AvatarError('账号不在当前飞书应用的头像读取范围内',404)
    # Names are only search hints. A picture is accepted solely by the bound open_id.
    try:
        profiles=cli_result(['contact','+search-user','--user-ids',account['openId']],'.',timeout=15)['data'].get('users',[])
        profile=next((item for item in profiles if item.get('open_id')==account['openId'] and item.get('is_cross_tenant') is not True),None)
        if not profile:raise AvatarError('当前用户无法读取此账号的资料',404)
        query=profile.get('localized_name')
        if not isinstance(query,str) or not 1<=len(query.strip())<=50 or query==account['openId']:raise AvatarError('此账号没有可用于头像查询的姓名',404)
        page_token=None;seen=set();user=None
        for _ in range(3):
            params={'query':query,'page_size':200}
            if page_token:params['page_token']=page_token
            page=cli_result(['api','GET','/open-apis/search/v1/user','--params',json.dumps(params,ensure_ascii=False)],'.',timeout=15)['data']
            user=next((item for item in page.get('users',[]) if item.get('open_id')==account['openId']),None)
            if user or not page.get('has_more'):break
            page_token=page.get('page_token')
            if not isinstance(page_token,str) or not page_token or page_token in seen:raise AvatarError('头像查询分页无法核对',502)
            seen.add(page_token)
        if not user:raise AvatarError('当前用户的搜索范围内未找到此账号的头像',404)
    except AvatarError:raise
    except Exception:raise AvatarError('当前用户暂时无法读取此账号的头像') from None
    avatar=user.get('avatar') or {}
    sizes=('avatar_640','avatar_240','avatar_72') if size=='large' else ('avatar_72','avatar_240','avatar_640')
    value=next((avatar.get(key) for key in sizes if avatar.get(key)),None)
    if not value:raise AvatarError('飞书未返回此账号的头像',404)
    return download_avatar(value,size)

def download_avatar(value,size='small',domains=CDN_DOMAINS):
    if size not in ('small','large'):raise AvatarError('头像尺寸无效',400)
    limit=1024*1024 if size=='large' else MAX_BYTES
    request=urllib.request.Request(avatar_url(value,domains),headers={'Accept':'image/png,image/jpeg,image/gif,image/webp'})
    # No Authorization/Cookie header and no redirects to another resource.
    opener=urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(request,timeout=12) as response:
            length=response.headers.get('Content-Length')
            if length and (not length.isdigit() or int(length)>limit):raise AvatarError('飞书头像超过读取容量',502)
            data=response.read(limit+1)
    except AvatarError:raise
    except Exception:raise AvatarError('飞书头像图片暂时无法读取') from None
    if not data or len(data)>limit:raise AvatarError('飞书头像超过读取容量或内容为空',502)
    return {'mime':image_mime(data),'data':base64.b64encode(data).decode('ascii')}

if __name__=='__main__':
    try:
        value=json.load(sys.stdin);print(json.dumps(read_avatar(value.get('accounts'),value.get('size','small'))))
    except Exception as error:
        print(json.dumps({'error':str(error) if isinstance(error,AvatarError) else '飞书头像暂时无法读取',
            'status':error.status if isinstance(error,AvatarError) else 503},ensure_ascii=False));sys.exit(1)
