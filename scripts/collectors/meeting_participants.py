"""Read attendance and display names for one verified Feishu meeting."""
import json
import pathlib
import re
import sys
import subprocess

from collect_archive import cli_result, parse_time
from lark_identity import context, default_tenant


def meeting_for_minutes(source, read):
    minute = source.get('minuteToken')
    if not minute or not source.get('title'):
        return None
    previous = source.get('participantDirectory') or {}
    candidates = [previous['meetingId']] if previous.get('minuteToken') == minute and previous.get('meetingId') else []
    cursor = None
    seen = set()
    while True:
        if candidates:
            result = read(['vc', '+detail', '--meeting-ids', ','.join(candidates)])
            matches = [str(m['meeting_id']) for m in result.get('meetings', [])
                       if m.get('minute_token') == minute and str(m.get('meeting_id')) in candidates]
            if len(set(matches)) == 1:
                return matches[0]
            if matches:
                raise ValueError('这条妙记关联了多个会议，无法核对参会名单')
        if cursor is False:
            return None
        args = ['vc', '+search', '--query', source['title'], '--page-size', '30']
        if cursor:
            args += ['--page-token', cursor]
        page = read(args)
        candidates = [str(item['id']) for item in page.get('items', []) if item.get('id')]
        cursor = page.get('page_token') if page.get('has_more') else False
        if cursor is not False:
            if not cursor or cursor in seen:
                raise ValueError('会议搜索分页未完成')
            seen.add(cursor)


def read_attendance(meeting_id, read):
    params = {'meeting_id': meeting_id, 'with_participants': True, 'user_id_type': 'open_id'}
    result = read(['vc', 'meeting', 'get', '--params', json.dumps(params)])
    info = result.get('meeting', result)
    if str(info.get('id')) != meeting_id or not isinstance(info.get('participants'), list):
        raise ValueError('参会快照未返回指定会议的人员列表')
    return info


def meeting_timing(info):
    # The VC meeting API expresses these timestamps in Unix seconds.
    start, end = (str(info.get(key, '')) for key in ('start_time', 'end_time'))
    if not re.fullmatch(r'[1-9][0-9]{0,9}', start):
        return {}
    timing = {'publishedAt': parse_time(start).isoformat()}
    if re.fullmatch(r'[1-9][0-9]{0,9}', end) and int(end) >= int(start):
        timing['durationMs'] = (int(end) - int(start)) * 1000
    return timing


def attendance(info):
    joined = [p for p in info['participants'] if str(p.get('first_join_time', '')).isdigit() and int(p['first_join_time']) > 0]
    accounts = sorted({p['id'] for p in joined if p.get('user_type') == 1 and p.get('id')})
    rooms = {p['id'] for p in joined if p.get('user_type') == 2 and p.get('id')}
    unknown = [p for p in joined if p.get('user_type') not in (1, 2) or not p.get('id')]
    complete = len({(p.get('user_type'), p.get('id')) for p in joined}) == int(info.get('participant_count_accumulated', -1))
    countable = complete and not rooms and not unknown
    return accounts, {'participantAccounts': len(accounts), 'meetingRooms': len(rooms), 'otherEndpoints': len(unknown),
                      'participantSnapshotComplete': complete, 'participantCount': len(accounts) if countable else None,
                      'participantCountBasis': 'platform_accounts' if countable else 'physical_people_unknown'}


def directory(info, identity, minute, previous, read):
    accounts, counts = attendance(info)
    ids = [key for key in accounts if re.fullmatch(r'ou_[a-zA-Z0-9_-]{1,197}', key)]
    names = {}
    for start in range(0, len(ids), 30):
        batch = ids[start:start + 30]
        try:
            page = read(['contact', '+search-user', '--user-ids', ','.join(batch), '--page-size', '30'])
            for user in page['users']:
                key, name = user.get('open_id'), user.get('localized_name')
                if key in batch and isinstance(name, str) and name.strip() and name.strip() != key:
                    names[key] = name.strip()
        except (RuntimeError, KeyError, OSError, subprocess.TimeoutExpired):
            continue
    missing = len(accounts) - len(names)
    if previous and previous.get('meetingId') == str(info['id']) and previous.get('context') == identity:
        for member in previous.get('members', []):
            if member['id'] in accounts and member.get('name'):
                names.setdefault(member['id'], member['name'])
    return {'meetingId': str(info['id']), 'minuteToken': minute, 'context': identity, 'counts': counts,
            'timing': meeting_timing(info), 'unresolvedOnRead': missing, 'members': [{'id': key, 'name': names.get(key, '')} for key in accounts]}


def check(source):
    read = lambda args: cli_result(args, pathlib.Path.cwd())['data']
    tenant = source.get('tenant') or default_tenant()
    identity = context(tenant)
    if not identity:
        raise ValueError('飞书当前未提供可核对的应用身份')
    mid = source.get('meetingId') or meeting_for_minutes(source, read)
    if not mid:
        raise ValueError('未找到与这条妙记录制标识一致的会议')
    roster = directory(read_attendance(mid, read), identity, source.get('minuteToken'), source.get('participantDirectory'), read)
    if context(tenant) != identity:
        raise ValueError('查询期间飞书身份已变化')
    return roster


if __name__ == '__main__':
    try:
        print(json.dumps({'ok': True, 'result': check(json.load(sys.stdin))}))
    except Exception:
        print(json.dumps({'ok': False, 'error': '未能核对这场会议的参会名单，请检查飞书读取权限及会议关联。'}, ensure_ascii=False))
        sys.exit(1)
