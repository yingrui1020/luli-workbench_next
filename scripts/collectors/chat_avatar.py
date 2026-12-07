"""Read the current avatar of one registered group. Return only image bytes."""
import json,re,sys
from collect_archive import cli_result
from contact_avatar import AvatarError,download_avatar,CDN_DOMAINS
from lark_identity import default_tenant

def read_avatar(source,size='small'):
    if size not in ('small','large'):raise AvatarError('头像尺寸无效',400)
    if not isinstance(source,dict) or source.get('tenant')!=default_tenant() or not re.fullmatch(r'oc_[a-zA-Z0-9_-]{4,128}',str(source.get('chatId',''))):
        raise AvatarError('群聊不在当前头像读取范围内',404)
    try:
        info=cli_result(['im','chats','get','--params',json.dumps({'chat_id':source['chatId']})],'.',timeout=15)['data']
    except Exception:raise AvatarError('当前用户暂时无法读取此群的头像',503) from None
    if info.get('chat_id') not in (None,source['chatId']):raise AvatarError('群头像与指定群聊不一致',502)
    if not info.get('avatar'):raise AvatarError('飞书未返回此群的头像',404)
    return download_avatar(info['avatar'],size,domains=(*CDN_DOMAINS,'byteimg.com'))

if __name__=='__main__':
    try:
        value=json.load(sys.stdin);print(json.dumps(read_avatar(value.get('source'),value.get('size','small'))))
    except Exception as error:
        print(json.dumps({'error':str(error) if isinstance(error,AvatarError) else '群头像暂时无法读取',
            'status':error.status if isinstance(error,AvatarError) else 503},ensure_ascii=False));sys.exit(1)
