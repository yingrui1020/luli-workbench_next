import csv, hashlib, io, json, pathlib, re, sys, xml.etree.ElementTree as ET

def text(e):
    if e.tag == 'cite': return '@'+e.get('user-name', e.get('title', ''))
    if e.tag == 'br': return '\n'
    if e.tag == 'bookmark': return e.get('name', '')
    sep = '\n' if e.tag in ('ul','ol','table','thead','tbody','tr','td','th','blockquote','callout') else ''
    return (e.text or '')+sep.join(text(c)+(c.tail or '') for c in e)

def normalize(source, content):
    if '<!DOCTYPE' in content.upper(): raise ValueError('unsupported XML')
    root=ET.fromstring('<root>'+content+'</root>'); blocks=[]; people={}; headings=[]; levels=[]; components=[]
    for e in root.iter('cite'):
        uid=e.get('user-id'); name=e.get('user-name')
        if uid and name: people.setdefault(uid,set()).add(name)
    def walk(e):
        nonlocal headings,levels
        inline=(e.text or '')+''.join(text(c)+(c.tail or '') for c in e if c.tag not in ('p','pre','ul','ol','li','table','h1','h2','h3','h4','h5','h6','blockquote','callout','grid','column','image','img','whiteboard','sheet','synced_reference','readonly-block','html5-block'))
        if re.match(r'^h[1-6]$',e.tag):
            depth=int(e.tag[1]);levels=[h for h in levels if h[0]<depth]+[(depth,inline.strip())];headings=[h[1] for h in levels]
        if e.tag in ('image','img','whiteboard','sheet','synced_reference','readonly-block','html5-block'):
            components.append({'type':e.tag,**e.attrib,'heading':' / '.join(headings)})
        if e.tag == 'table':
            # Preserve row/column spans in raw; search text carries each row as one unit.
            rows=[]
            for i,tr in enumerate(e.iter('tr')):
                cells=[text(c).strip() for c in tr if c.tag in ('td','th')]
                rowid=next((n.get('id') for n in tr.iter() if n.get('id')),e.get('id'))
                if any(cells): blocks.append({'id':rowid,'personOpenIds':[c.get('user-id') for c in tr.iter('cite') if c.get('user-id')],'type':'row','heading':' / '.join(headings),'text':' | '.join(cells),'table':e.get('id'),'row':i+1,'cells':cells})
            for child in e.iter():
                if child.tag in ('image','img','whiteboard','sheet','synced_reference','readonly-block','html5-block'):
                    components.append({'type':child.tag,**child.attrib,'heading':' / '.join(headings)})
            return
        if e.tag in ('p','pre','li','h1','h2','h3','h4','h5','h6','title') and e.get('id'):
            value=inline.strip()
            if value:
                blocks.append({'id':e.get('id'),'personOpenIds':[c.get('user-id') for c in e.iter('cite') if c.get('user-id') and '@'+c.get('user-name','') in value],'type':e.tag,'heading':' / '.join(headings),'text':value})
                if e.get('source-token'):blocks[-1]['embeddedSource']={'documentToken':e.get('source-token'),'blockId':e.get('original-block-id'),'containerBlockId':e.get('container-block-id')}
            # Nested list items are indexed separately, parent repetitions are filtered in search.
        for c in e: walk(c)
    for e in root:walk(e)
    seen=set();blocks=[b for b in blocks if not (b['id'] in seen or seen.add(b['id']))]
    return {'blocks':blocks,'people':[{'openId':k,'aliases':sorted(v)} for k,v in people.items()],'components':components}

def sheet_blocks(data, meta):
    value=data.get('data',{}); raw=value.get('annotated_csv',value.get('csv',''))
    # Row markers occur outside quoted CSV records; csv.reader handles embedded newlines.
    cleaned=[]; indices=[]; quoted=False
    for line in raw.splitlines(keepends=True):
        match=re.match(r'^\[row=(\d+)\] ',line) if not quoted else None
        if match:
            indices.append(int(match.group(1)));line=line[match.end():]
        cleaned.append(line)
        # Doubled quotes toggle twice and therefore preserve the current state.
        if line.count('"')%2:quoted=not quoted
    lines=list(csv.reader(io.StringIO(''.join(cleaned)))); blocks=[]
    if len(indices)!=len(lines):raise ValueError('CSV row markers mismatch')
    for row,record in zip(indices,lines):
        if not record: continue
        if not any(c.strip() for c in record):continue
        partial=meta.get('columnStart',1)>1 or meta.get('columnEnd',meta.get('column_count',0))<meta.get('column_count',0)
        suffix=f"-c{meta.get('columnStart',1)}" if partial else ''
        blocks.append({'id':f"{meta['sheet']}-{row}{suffix}",'type':'sheet-row','heading':meta['name'],'text':' | '.join(record),'cells':record,'row':row,'sheet':meta['sheet'],'token':meta['token'],'columnStart':meta.get('columnStart',1),'colIndices':value.get('col_indices',[])})
    return blocks

def attach_roster_cells(blocks, rich, structure, revision):
    """Bind native user mentions and merge anchors only to matching immutable CSV cells."""
    if revision is None or any(str(v.get('revision')) != str(revision) for v in (rich, structure)) or rich.get('has_more'):
        raise ValueError('名册、显示值与合并范围的版本有差异')
    if not rich.get('ranges'):raise ValueError('名册原格范围未读完整')
    merges={m['range'].split(':')[0]:m['range'] for m in structure.get('merged_cells',[]) if m.get('range')}
    by_row={}
    for block in blocks:
        by_row.setdefault(block['row'], []).append(block)
    people={}
    for rect in rich.get('ranges',[]):
        if rect.get('truncated') or not rect.get('actual_range') or rect.get('actual_range')!=rect.get('range'): raise ValueError('单元格范围不完整')
        if len(rect['row_indices'])!=len(rect['cells']):raise ValueError('行数不匹配')
        for row,cells in zip(rect['row_indices'],rect['cells']):
            if len(rect['col_indices'])!=len(cells):raise ValueError('列数不匹配')
            for column,cell in zip(rect['col_indices'],cells):
                address=f'{column}{row}'
                for b in by_row.get(row,[]):
                    cols=b.get('colIndices',[])
                    if column not in cols or str(cell.get('value',''))!=b['cells'][cols.index(column)]: continue
                    if address in merges: b.setdefault('mergedCells',{})[address]=merges[address]
                    pattern,ids=[],[]
                    for mark in cell.get('rich_text',[]):
                        uid=mark.get('mention_token','')
                        text=mark.get('text','')
                        name=text.lstrip('@').strip()
                        if name and mark.get('type')=='mention' and mark.get('mention_type')==0 and re.fullmatch(r'ou_[A-Za-z0-9_-]+',uid):
                            people.setdefault(uid,set()).add(name)
                            ids.append(uid)
                            pattern.append(r'@([^@\r\n]+?)')
                        else:
                            pattern.append(re.escape(text))
                    if ids:
                        b.setdefault('cellPeople',{})[address]=ids
                        match=re.fullmatch(''.join(pattern),cell.get('value',''))
                        b.setdefault('cellDisplayNames',{})[address]=[s.strip() for s in match.groups()] if match else []
    return [{'openId':uid,'aliases':sorted(names)} for uid,names in people.items()]

if __name__=='__main__':
    raw=pathlib.Path(sys.argv[1]);out=pathlib.Path(sys.argv[2]);out.mkdir(parents=True,exist_ok=True)
    sources=json.loads((raw/'sources.json').read_text());emb=json.loads((raw/'embedded-sheets.json').read_text())
    for source in sources:
        sid=source['id']; file=raw/f'{sid}-full.xml'
        normalized=normalize(source,file.read_text()) if file.exists() else {'blocks':[],'people':[],'components':[]}
        manifest=json.loads((raw/f'{sid}-full-manifest.json').read_text())
        source.update({'revision':manifest.get('revision'),'capturedAt':manifest.get('captured_at'),'status':'read' if manifest.get('ok') else 'pending'})
        tables=[]
        if sid=='supply':
            tables=[json.loads(f.read_text()) for f in raw.glob('sheet-*-manifest.json') if json.loads(f.read_text()).get('primary')]
            source.update({'status':'read','revision':2526})
        else:
            for token,refs in emb.items():
                for ref in refs:
                    if ref['source']!=sid: continue
                    m=raw/f"sheet-{token}-{ref['sheet']}-manifest.json"
                    if m.exists():tables.append(json.loads(m.read_text()))
        for meta in tables:
            file=raw/f"sheet-{meta['token']}-{meta['sheet']}.json"
            if file.exists() and meta.get('ok'):
                blocks=sheet_blocks(json.loads(file.read_text()),meta); normalized['blocks'].extend(blocks)
        normalized['tables']=tables; normalized['source']=source
        (out/f'{sid}.json').write_text(json.dumps(normalized,ensure_ascii=False,indent=2))
    print(json.dumps({'sources':len(sources),'output':str(out)}))
