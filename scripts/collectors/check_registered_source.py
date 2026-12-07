"""Read check evidence for a registered source, with files confined to temporary storage."""

import json
import pathlib
import re
import subprocess
import sys
from urllib.parse import quote

from collect_archive import cli_result, message_args, pages, parse_time, raw_chat_pages, raw_chat_message, message_content
from document_metadata import check as document_metadata
from meeting_participants import attendance, meeting_for_minutes
from native_docx import current_graph
from supplement_source import comments


def document(source, parts, depth, read, policy=None):
    result = document_metadata(source, verify_modified=True)
    if depth != 'deep' or result['revision'] is None:
        return result
    native_kind, token = result['nativeKind'], result['nativeToken']
    threads = []
    if 'comments' in parts:
        threads, _, errors = comments('sheet' if native_kind == 'sheets' else native_kind, token)
        if errors:
            raise RuntimeError('飞书评论清单未能完整读取：' + errors[0])
        replies = [reply for thread in threads for reply in thread['reply_list']['replies']]
        result['comments'] = {'count': len(threads), 'replies': len(replies)}
    else:
        replies = []

    if parts & {'images', 'attachments'}:
        inventory = []
        if native_kind == 'docx':
            graph = current_graph(token, read)
            if str(graph['revision']) != str(result['revision']):
                raise RuntimeError('检查期间在线文档发生变化，请稍后重新检查')
            policy = policy or {}
            allowed = {(row['documentId'], row['blockId']) for row in policy.get('allowedSyncedBlocks', [])}
            excluded = {(row['componentId'], row['documentId'], row['blockId'])
                        for row in policy.get('excludedComponents', [])}
            nodes = list(graph['blocks'])
            for block in graph['blocks']:
                ref = block.get('reference_synced') or {}
                pair = (ref.get('source_document_id'), ref.get('source_block_id'))
                if pair in allowed and (block['block_id'], *pair) not in excluded:
                    nodes.extend(current_graph(pair[0], read, root_id=pair[1])['blocks'])
            blocks = {23: ('file', 'attachments'), 27: ('image', 'images'), 43: ('board', 'images')}
            for block in nodes:
                entry = blocks.get(block['block_type'])
                if not entry or entry[1] not in parts:
                    continue
                field, part = entry
                asset_token = (block.get(field) or {}).get('token')
                if not isinstance(asset_token, str) or not asset_token:
                    raise RuntimeError('飞书文档块未返回可靠的图片或附件标识')
                inventory.append({'id': asset_token, 'part': part})
        else:
            # Workbook APIs do not supply a complete inventory of embedded and floating media.
            result['inventoryUnavailable'] = '飞书未提供该类文档可完整核对的图片与附件清单'
        for reply in replies if 'images' in parts else []:
            for asset_token in (reply.get('extra') or {}).get('image_list') or []:
                if not isinstance(asset_token, str) or not asset_token:
                    raise RuntimeError('飞书评论未返回可靠的图片标识')
                inventory.append({'id': asset_token, 'part': 'images'})
        if 'inventoryUnavailable' not in result:
            result['attachments'] = inventory
    after = document_metadata(source)
    fields = ('nativeToken', 'revision', 'modifiedAt')
    if any(result[field] != after[field] for field in fields):
        raise RuntimeError('检查期间在线文档发生变化，请稍后重新检查')
    return result


def attachment_message(row):
    if row.get('deleted') is True:
        return False
    kind = row.get('msg_type', row.get('message_type'))
    if kind in ('image', 'file', 'audio', 'video', 'media'):
        return True
    if kind == 'post':
        content = row.get('content')
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False)
        return bool(re.search(r'"(?:image_key|file_key)"\s*:', content))
    return False


def chat(source, window, cwd, scope=None, checked_threads=()):
    def message_list(command, parameters):
        args, _ = message_args(command, cwd, parameters)
        args = [arg for arg in args if arg != '--download-resources']
        messages, history = pages([*args, '--no-reactions'], cwd, 'messages')
        if any(page['data'].get('truncations') for page in history):
            raise RuntimeError('飞书返回的消息列表被截断')
        return messages

    start, end = (parse_time(window[key]) for key in ('from', 'to'))
    scope_end = parse_time((scope or window)['to'])
    bounds={'start':window['from'],'end':window['to']}
    messages,_ = raw_chat_pages(source,bounds,cwd)
    messages = [dict(row,content=message_content(row)) for row in messages if start <= parse_time(row['create_time']) < end]
    threads = {row['thread_id'] for row in messages if row.get('thread_id')} - set(checked_threads)
    known = {row['message_id'] for row in messages}
    reply_bounds={'start':window['from'],'end':(scope or window)['to']}
    for thread in sorted(threads):
        for reply in message_list(['im','+threads-messages-list'], ['--thread',thread]):
            if reply.get('chat_id') not in (None,source['chatId']): continue
            if not start <= parse_time(reply['create_time']) < scope_end or reply['message_id'] in known: continue
            row=raw_chat_message(source,reply['message_id'],reply_bounds,cwd)
            messages.append(dict(row,thread_id=thread,content=message_content(row)))
            known.add(row['message_id'])
    indexed, later = {}, {}
    for row in messages:
        if row.get('chat_id') not in (None, source['chatId']):
            raise RuntimeError('消息结果与登记群聊不匹配')
        created = parse_time(row['create_time'])
        if start <= created < scope_end:
            identifier = row['message_id']
            evidence = {'id': identifier, 'createdAt': created.isoformat(), 'hasAttachment': attachment_message(row)}
            if row.get('thread_id'):
                evidence['threadId'] = row['thread_id']
            target = indexed if created < end else later
            if identifier in target and target[identifier] != evidence:
                raise RuntimeError('群消息在分页期间发生变化，请重新核对')
            target[identifier] = evidence
    return {'complete': True, 'messages': list(indexed.values()),
            'laterReplies': list(later.values()), 'checkedThreads': sorted(threads)}


def meeting(source, parts, read):
    artifacts = {}
    minute = source.get('minuteToken')
    mid = source.get('meetingId')
    info = None
    if not mid and minute and 'roster' in parts:
        mid = meeting_for_minutes(source, read)
    if mid:
        params = {'meeting_id': mid, 'user_id_type': 'open_id', 'with_participants': 'roster' in parts}
        info = read(['vc', 'meeting', 'get', '--params', json.dumps(params)]).get('meeting', {})
        if str(info.get('id')) != mid:
            raise RuntimeError('会议结果与登记来源不匹配')
        if info.get('note_id') and parts & {'summary', 'transcript'} and not minute:
            note = read(['note', '+detail', '--note-id', str(info['note_id'])])
            note = note.get('note', note)
            if 'summary' in parts and note.get('note_doc_token'):
                artifacts['summary'] = True
            if 'transcript' in parts and note.get('verbatim_doc_token'):
                artifacts['transcript'] = True
            elif 'transcript' in parts and note.get('note_display_type') == 'unified':
                result = read(['note', '+transcript', '--note-id', str(info['note_id'])])
                if result.get('transcript_file') or result.get('saved_path') or result.get('transcript'):
                    artifacts['transcript'] = True
        if 'recording' in parts and not minute:
            response = read(['api', 'GET', '/open-apis/vc/v1/meetings/' + quote(mid, safe='') + '/recording'])
            recording = response.get('recording') or {}
            link = recording.get('url')
            if isinstance(link, str) and link.startswith('https://'):
                link_token = re.search(r'/minutes/([a-zA-Z0-9_-]+)(?:[/?#]|$)', link)
                if link_token:
                    minute = link_token[1]
            elif response.get('has_recording') is False:
                artifacts['recording'] = False
    if minute:
        path = '/open-apis/minutes/v1/minutes/' + quote(minute, safe='')
        wanted = (parts & {'transcript', 'summary'}) - artifacts.keys()
        if wanted:
            data = read(['api', 'GET', path + '/artifacts'])
            for part in wanted:
                value = data.get(part)
                if isinstance(value, str):
                    artifacts[part] = bool(value.strip())
                elif value is False:
                    artifacts[part] = False
        if 'recording' in parts:
            data = read(['api', 'GET', path + '/media'])
            link = data.get('download_url')
            if isinstance(link, str) and link.startswith('https://'):
                artifacts['recording'] = True
            elif data.get('has_recording') is False:
                artifacts['recording'] = False
    result = {'artifacts': artifacts}
    if 'roster' in parts and isinstance((info or {}).get('participants'), list):
        ids, roster = attendance(info)
        if roster['participantSnapshotComplete']:
            artifacts['roster'] = bool(ids)
            result['rosterIds'] = ids
    return result


def check(item, cwd):
    source = item['source']
    parts = set(item['policy']['parts'])
    kind = source['kind']
    def read(args):
        return cli_result(args, cwd)['data']
    if kind == 'document':
        value = document(source, parts, item['strategy']['depth'], read, item['policy'])
    elif kind == 'chat':
        value = chat(source, item['range'], cwd, item.get('scopeRange'), item.get('checkedThreads', []))
    elif kind == 'meeting':
        value = meeting(source, parts, read)
    else:
        raise ValueError('人工材料仅核验本地文件')
    return {'identity': source['identity'], **value}


if __name__ == '__main__':
    try:
        print(json.dumps({'ok': True, 'result': check(json.load(sys.stdin), pathlib.Path.cwd())}, ensure_ascii=False))
    except Exception as error:
        failure = getattr(error, 'safe_error', None) or {}
        status = 429 if str(failure.get('code')) in ('429', '99991400') or failure.get('subtype') == 'rate_limit' else 502
        message = '飞书读取超时' if isinstance(error, subprocess.TimeoutExpired) else str(error)[:400]
        print(json.dumps({'ok': False, 'status': status, 'error': message}, ensure_ascii=False))
        sys.exit(1)
