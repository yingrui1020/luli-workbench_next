"""Capture the visible fields and filtered records of one registered Base view."""
import datetime
import hashlib
import json
import re
from urllib.parse import parse_qs, urlsplit
from lark_identity import is_lark_host


VIEW_QUERY = {'record_scope': 'view_filtered_records', 'field_scope': 'view_visible_fields'}


def scope_args(source):
    url = urlsplit(source['url'])
    path = re.fullmatch(r'/(?:base|bitable)/([a-zA-Z0-9_-]{1,128})/?', url.path)
    params = parse_qs(url.query, keep_blank_values=True)
    scope = source['bitable']
    base, table, view = (scope.get(k, '') for k in ('baseToken', 'tableId', 'viewId'))
    wiki = re.fullmatch(r'/wiki/[a-zA-Z0-9_-]{1,128}/?',url.path)
    resolved_wiki = wiki and source.get('nativeKind') == 'bitable' and source.get('nativeToken') == base
    if (url.scheme != 'https' or url.username or url.password
            or not is_lark_host(url.hostname)
            or not ((path and path[1] == base) or resolved_wiki) or params.get('table') != [table] or params.get('view') != [view]
            or not re.fullmatch(r'tbl[a-zA-Z0-9]{1,125}', table)
            or not re.fullmatch(r'vew[a-zA-Z0-9]{1,125}', view)):
        raise RuntimeError('多维表格链接与已登记的数据表或视图不一致')
    return ['--base-token', base], ['--table-id', table], ['--view-id', view]


def read_view(call, args, view_id):
    view = call(['base', '+view-get', *args]).get('view') or {}
    if view.get('id') != view_id:
        raise RuntimeError('飞书返回的视图与登记来源不一致')
    filters = call(['base', '+view-get-filter', *args]).get('filter')
    if not isinstance(filters, dict) or not isinstance(filters.get('conditions'), list):
        raise RuntimeError('无法核对多维表格的视图筛选条件')
    return {'id': view['id'], 'name': view.get('name'), 'type': view.get('type'),
            'configuration': view.get('_meta') or {}, 'filter': filters}


def read_page(call, args, offset, limit):
    page = call(['base', '+record-list', *args, '--offset', str(offset), '--limit', str(limit)])
    query = page.get('query_context') or {}
    if any(query.get(key) != value for key, value in VIEW_QUERY.items()):
        raise RuntimeError('飞书未确认按指定视图筛选记录和字段')
    rows, ids = page.get('data'), page.get('record_id_list')
    field_ids, labels, types = (page.get(key) for key in ('field_id_list', 'fields', 'field_type_list'))
    if (any(not isinstance(value, list) for value in (rows, ids, field_ids, labels, types))
            or len(rows) != len(ids) or len(rows) > limit
            or not all(isinstance(key, str) and re.fullmatch(r'[a-zA-Z0-9_-]{1,128}', key) for key in ids + field_ids)
            or len(set(field_ids)) != len(field_ids) or len(field_ids) != len(labels) or len(labels) != len(types)
            or not all(isinstance(label, str) for label in labels)
            or not all(isinstance(row, list) and len(row) == len(field_ids) for row in rows)
            or type(page.get('has_more')) is not bool or type(page.get('rev')) is not int):
        raise RuntimeError('多维表格返回的字段、记录或分页标识不完整')
    if page['has_more'] and not rows:
        raise RuntimeError('多维表格分页没有返回记录，无法确认获取完整')
    return page


def view_revision(view, page):
    basis = [view, *(page[key] for key in ('rev', 'field_id_list', 'fields', 'field_type_list'))]
    return hashlib.sha256(json.dumps(basis, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def display_cell(value):
    if value is None:
        return ''
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '、'.join(part for part in (display_cell(item) for item in value) if part != '')
    if isinstance(value, dict):
        link = value.get('link') if isinstance(value.get('link'), str) and value.get('link').strip() else None
        label = value.get('name') if isinstance(value.get('name'), str) else value.get('text') if isinstance(value.get('text'), str) else None
        if link:
            clean_link = link.strip()
            clean_label = label.strip() if label else ''
            return f'{clean_label} ({clean_link})' if clean_label and clean_label != clean_link else clean_link
        for key in ('name', 'text'):
            if isinstance(value.get(key), str):
                return value[key]
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def collect_cell_people(value, field_type, people_map):
    found = []
    is_user_field = str(field_type or '').lower() in ('user', 'person', 'created_user', 'modified_user', '11', '1003', '1004')

    def visit(item):
        if isinstance(item, list):
            for entry in item:
                visit(entry)
        elif isinstance(item, dict):
            uid = item.get('open_id') or item.get('openId') or item.get('user_id') or item.get('id')
            if not isinstance(uid, str) or not uid.strip():
                return
            uid = uid.strip()
            non_person_prefix = uid.startswith(('opt', 'rec', 'tbl', 'vew', 'fld', 'doc', 'sht', 'bascn'))
            is_person = (
                bool(re.fullmatch(r'ou_[A-Za-z0-9_-]+', uid))
                or ('open_id' in item or 'openId' in item)
                or (is_user_field and not non_person_prefix)
                or (any(k in item for k in ('en_name', 'email', 'avatar_url')) and not non_person_prefix)
            )
            if is_person:
                name = item.get('name') or item.get('en_name') or item.get('text') or ''
                bucket = people_map.setdefault(uid, set())
                if isinstance(name, str) and name.strip():
                    bucket.add(name.strip())
                if uid not in found:
                    found.append(uid)

    visit(value)
    return found


def capture_view(source, call):
    base_args, table_args, view_args = scope_args(source)
    scope = source['bitable']
    args = [*base_args, *table_args, *view_args]
    base = call(['base', '+base-get', *base_args]).get('base') or {}
    table_result = call(['base', '+table-get', *base_args, *table_args])
    table = table_result.get('table') or {}
    if base.get('base_token') != scope['baseToken'] or table.get('id') != scope['tableId']:
        raise RuntimeError('飞书返回的多维表格或数据表与登记来源不一致')
    definitions = {field['id']: field for field in table_result.get('fields', [])}
    view = read_view(call, args, scope['viewId'])

    page = read_page(call, args, 0, 100)
    revision = view_revision(view, page)
    fields = []
    for field_id, name, field_type in zip(page['field_id_list'], page['fields'], page['field_type_list']):
        field = definitions.get(field_id)
        if not field or field.get('name') != name:
            raise RuntimeError('多维表格字段在获取期间变化，请重试')
        fields.append({'id': field_id, 'name': name, 'type': field_type, 'definition': field})

    query = page['query_context']
    native_revision = page['rev']
    timezone = page.get('timezone')
    records = {}
    pages = 0
    while True:
        for record_id, values in zip(page['record_id_list'], page['data']):
            if record_id in records:
                raise RuntimeError('多维表格分页返回重复记录，请重试')
            records[record_id] = values
        pages += 1
        if not page['has_more']:
            break
        page = read_page(call, args, len(records), 100)
        if view_revision(view, page) != revision or page.get('timezone') != timezone:
            raise RuntimeError('多维表格在分页期间更新，请重试以保存同一版本')

    if read_view(call, args, scope['viewId']) != view:
        raise RuntimeError('多维表格视图在获取期间变化，请重试')
    labels = [field['name'] for field in fields]
    field_types = [field['type'] for field in fields]
    title = ' · '.join(part for part in (base.get('name'), table.get('name'), view.get('name')) if part) or source.get('title')
    blocks = []
    people_map = {}
    for record_id, values in records.items():
        cells = [display_cell(value) for value in values]
        row_people = []
        for value, ftype in zip(values, field_types):
            for uid in collect_cell_people(value, ftype, people_map):
                if uid not in row_people:
                    row_people.append(uid)
        row_block = {'id': record_id, 'type': 'row', 'heading': view.get('name'), 'columnLabels': labels, 'cells': cells,
                     'text': '\n'.join(f'{name}：{value}' for name, value in zip(labels, cells) if value)}
        if row_people:
            row_block['personOpenIds'] = row_people
        blocks.append(row_block)
    if not blocks and fields:
        blocks.append({'id': 'view-fields', 'type': 'paragraph', 'heading': view.get('name'),
                       'text': '当前视图没有记录。字段：' + '、'.join(labels)})
    people = [{'openId': uid, 'aliases': sorted(names)} for uid, names in people_map.items()]
    source.update(title=title, revision=revision, status='read', capturedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  coverage={'scope': '指定多维表格视图', 'complete': True, 'completeWithinScope': True,
                            'paginationComplete': True, 'blocks': len(blocks), 'fields': len(fields),
                            'records': len(records), 'pages': pages})
    original = {'bitable': {'base': {'token': scope['baseToken'], 'name': base.get('name')}, 'table': table,
                           'view': view, 'fields': fields, 'records': [{'id': key, 'values': value} for key, value in records.items()],
                           'queryContext': query, 'nativeRevision': native_revision, 'timezone': timezone, 'url': source['url']}}
    return {'source': source, 'normalized': {'source': source, 'original': original, 'blocks': blocks,
            'components': [], 'people': people, 'media': [], 'attachments': [], 'comments': []}}
