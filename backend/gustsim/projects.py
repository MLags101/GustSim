"""Small project workspaces persisted in the existing named data volume."""
import json
import re
import time
from . import config, db

def path(identifier):
    if not re.fullmatch('[a-f0-9]{32}',identifier):raise ValueError('Invalid simulation identifier')
    return config.DATA/'projects'/(identifier+'.json')

def save(identifier,body):
    name=body.get('name','New simulation')
    if not isinstance(name,str) or not 1<=len(name)<=120:raise ValueError('Simulation name must contain 1–120 characters')
    if not isinstance(body.get('workspace',{}),dict):raise ValueError('Workspace must be an object')
    # archived hides a draft from the dashboard; the file is kept, and saving it again unhides it.
    record={'id':identifier,'name':name,'updated':time.time(),'archived':bool(body.get('archived',False)),'workspace':body.get('workspace',{})}
    data=json.dumps(record)
    if len(data)>2_000_000:raise ValueError('Workspace is too large')
    target=path(identifier);target.parent.mkdir(parents=True,exist_ok=True)
    tmp=target.with_suffix('.'+db.uid()+'.tmp');tmp.write_text(data,encoding='utf-8');tmp.replace(target)
    return record

def read(identifier):
    target=path(identifier)
    if not target.is_file():raise KeyError('Simulation not found')
    try:return json.loads(target.read_text(encoding='utf-8'))
    except ValueError as e:raise ValueError('This draft file is damaged and cannot be opened. It is kept in the data volume.') from e

def listing():
    """Every draft without its workspace. An unreadable file is listed as such: it must not hide the others."""
    records=[]
    for p in (config.DATA/'projects').glob('*.json'):
        try:
            data=json.loads(p.read_text(encoding='utf-8'))
            records.append({'id':data['id'],'name':data['name'],'updated':float(data['updated']),**{k:v for k,v in data.items() if k not in ('workspace','id','name','updated')}})
        except FileNotFoundError:continue
        except (OSError,ValueError,KeyError,TypeError,AttributeError):
            try:updated=p.stat().st_mtime
            except OSError:continue
            records.append({'id':p.stem,'name':'Unreadable draft','updated':updated,'archived':False,'unreadable':True})
    return sorted(records,key=lambda r:r['updated'],reverse=True)
