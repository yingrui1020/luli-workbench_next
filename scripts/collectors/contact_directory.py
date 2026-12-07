"""Read a bounded set of account candidates. Never emits credentials."""
import json,pathlib,subprocess,sys
from capture_source import LARK_BIN,ENV
from collect_archive import cli_result
from lark_identity import default_tenant

def search(query):
    if not isinstance(query,str) or not 1<=len(query.strip())<=50:raise ValueError('请填写 1 至 50 字的姓名或邮箱')
    status=subprocess.run([LARK_BIN,'auth','status','--json'],env=ENV,capture_output=True,text=True,timeout=15)
    try:auth=json.loads(status.stdout)
    except ValueError:raise RuntimeError('飞书登录状态不可用') from None
    app=auth.get('appId')
    if status.returncode or not isinstance(app,str) or not app or not auth.get('identities',{}).get('user',{}).get('available'):raise RuntimeError('请先在本机完成飞书用户身份登录')
    result=cli_result(['contact','+search-user','--query',query.strip(),'--exclude-external-users','--page-size','30'],pathlib.Path.cwd())['data']
    users=result.get('users')
    if not isinstance(users,list):raise RuntimeError('通讯录返回格式无法核对')
    return {'items':[{'name':user.get('localized_name') or user['open_id'],'department':user.get('department') or '',
        'email':user.get('enterprise_email') or '', 'account':{'provider':'feishu','tenant':default_tenant(),'scope':'lark-app:'+app,'openId':user['open_id'],'displayName':user.get('localized_name') or user['open_id']}}
        for user in users if isinstance(user.get('open_id'),str) and user['open_id'].startswith('ou_') and user.get('is_cross_tenant') is not True],
        'hasMore':result.get('has_more') is True}

if __name__=='__main__':
    try:print(json.dumps(search(json.load(sys.stdin)['query']),ensure_ascii=False))
    except Exception as error:print(json.dumps({'error':str(error)[:600]},ensure_ascii=False));sys.exit(1)
