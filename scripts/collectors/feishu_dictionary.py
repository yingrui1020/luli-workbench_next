"""Attach Feishu Lingo cards to their occurrences in the already selected text."""
import hashlib
import json
import re
import time
from html.parser import HTMLParser


class CardText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)

    def handle_endtag(self, tag):
        if tag in ('p', 'div', 'li'):
            self.parts.append('\n')

    def handle_starttag(self, tag, attrs):
        if tag == 'br':
            self.parts.append('\n')


def descriptions(value):
    for field in ('rich_text', 'description'):
        raw = (value.get(field) or '').strip()
        if not raw:
            continue
        if re.search(r'</?[a-zA-Z][^>]*>', raw):
            parser = CardText()
            parser.feed(raw)
            raw = ''.join(parser.parts).strip()
        if raw:
            yield raw


def card(entity, expected_id):
    if entity.get('id') != expected_id:
        raise ValueError('飞书返回的词条编号与请求不一致')
    names = [v['key'] for v in entity.get('main_keys', []) if v.get('key')]
    aliases = [v['key'] for v in entity.get('aliases', []) if v.get('key')]
    definitions = list(dict.fromkeys(text for value in [entity, *entity.get('i18n_descs', [])]
                                     for text in descriptions(value)))
    if not names or not definitions:
        return None
    return {'id': expected_id, 'names': names, 'aliases': aliases,
            'definitions': definitions, 'updatedAt': entity.get('update_time'),
            'text': '\n'.join([*names, *aliases, *definitions])}


def text_batches(blocks):
    # The highlight API accepts 1,000 characters. Overlap long paragraphs so
    # a term straddling a request boundary can still be recognized.
    batch, spans = '', []
    for block in blocks:
        text = block.get('text')
        if not block.get('id') or not isinstance(text, str) or not text.strip():
            continue
        for start in range(0, len(text), 900):
            part = text[start:start + 1000]
            if batch and len(batch) + len(part) + 1 > 1000:
                yield batch, spans
                batch, spans = '', []
            if batch:
                batch += '\n'
            spans.append((len(batch), len(batch) + len(part), block['id']))
            batch += part
            if start + len(part) == len(text):
                break
    if batch:
        yield batch, spans


def occurrence(text, phrase, spans):
    name, span = phrase.get('name'), phrase.get('span') or {}
    start, end = span.get('start'), span.get('end')
    if not name or type(start) is not int or type(end) is not int or not 0 <= start < end:
        return None
    positions = set()
    if text[start:end] == name:
        positions.add(start)
    raw = text.encode('utf-8')
    if raw[start:end] == name.encode('utf-8'):
        positions.add(len(raw[:start].decode('utf-8')))
    owners = {key for pos in positions for left, right, key in spans if left <= pos and pos + len(name) <= right}
    return next(iter(owners)) if len(owners) == 1 else None


def annotate(snapshot, previous, read, *, budget=75, clock=time.monotonic):
    blocks = snapshot.get('blocks', [])
    # Copy on resume/repair: the previous immutable version is also used as the checkpoint.
    blocks_by_id = {b['id']: b for b in blocks if b.get('id')}
    batches = list(text_batches(blocks))
    signature = hashlib.sha256(json.dumps(
        [(text, spans) for text, spans in batches], ensure_ascii=False,
        separators=(',', ':')).encode()).hexdigest()
    previous = previous or {}
    prior = previous.get('source', {}).get('coverage', {}).get('dictionary', {})
    resume = prior.get('state') == 'partial' and prior.get('inputHash') == signature
    offset = prior.get('nextBatch', 0) if resume else 0
    if type(offset) is not int or not 0 <= offset < max(1, len(batches)):
        resume, offset = False, 0
    mentions = {b['id']: list(b['dictionaryMentions']) for b in previous.get('blocks', [])
                if resume and b.get('dictionaryMentions') and b['id'] in blocks_by_id}
    cards = dict(previous.get('dictionaryCards', {})) if resume else {}
    state, detail, deadline = 'complete', '', clock() + budget
    path = '/open-apis/lingo/v1/entities'
    failed_ids, first_incomplete = set(), None

    def missing_scope(error):
        safe = getattr(error, 'safe_error', {}) or {}
        return safe.get('subtype') == 'missing_scope' or str(safe.get('code')) in ('99991672', '99991679')

    def request(method, resource, payload=None):
        remaining = deadline - clock()
        if remaining < 1:
            raise TimeoutError()
        return read(method, resource, payload, min(15, remaining))

    try:
        for index in range(offset, len(batches)):
            text, spans = batches[index]
            result = request('POST', path + '/highlight', {'text': text})
            phrases = result.get('phrases') if result else []
            if 'phrases' in result and phrases is None:
                phrases = []
            if not isinstance(phrases, list):
                raise ValueError('飞书没有返回有效的识别结果')
            for phrase in phrases:
                block_id = occurrence(text, phrase, spans)
                if not block_id:
                    continue
                for entity_id in dict.fromkeys(phrase.get('entity_ids', [])):
                    if not isinstance(entity_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', entity_id):
                        continue
                    if entity_id in failed_ids:
                        continue
                    if entity_id not in cards:
                        try:
                            data = request('GET', path + '/' + entity_id)
                            cards[entity_id] = card(data.get('entity', {}), entity_id)
                        except Exception as error:
                            if missing_scope(error) or clock() >= deadline:
                                raise
                            failed_ids.add(entity_id)
                            if first_incomplete is None:
                                first_incomplete = index
                            continue
                    if cards[entity_id]:
                        entry = {'name': phrase['name'], 'entityId': entity_id}
                        found = mentions.setdefault(block_id, [])
                        if entry not in found:
                            found.append(entry)
            offset = index + 1
    except Exception as error:
        if missing_scope(error):
            state, detail = 'permission', '飞书应用缺少查看词典词条权限（baike:entity:readonly）。'
            cards, mentions, offset = {}, {}, 0
        else:
            state = 'partial'
    if state != 'permission' and first_incomplete is not None:
        state, offset = 'partial', min(offset, first_incomplete)
    if state == 'partial':
        detail = '部分词条未读完，下次获取这份资料时重试。'
    for block_id, block in blocks_by_id.items():
        block.pop('dictionaryMentions', None)
        if block_id in mentions:
            block['dictionaryMentions'] = sorted(mentions[block_id], key=lambda m: (m['name'], m['entityId']))
    snapshot['dictionaryCards'] = {key: value for key, value in cards.items() if value}
    coverage = snapshot['source'].setdefault('coverage', {})
    coverage['dictionary'] = {'state': state, 'inputHash': signature,
                              'nextBatch': offset, 'batches': len(batches),
                              'entries': len(snapshot['dictionaryCards']), 'detail': detail}
