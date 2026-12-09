"""OpenRouter transport with hot-reloaded administrator proxy configuration."""
import json
import os
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
import requests
import queue_v2 as q

CONFIG=q.BASE/'.env.proxy'

def validate(value):
    if not value:return ''
    try:
        parsed=urlsplit(value)
        if parsed.scheme not in ('http','https','socks5','socks5h') or not parsed.hostname or not parsed.port:
            raise ValueError()
        if parsed.path not in ('','/') or parsed.query or parsed.fragment or any(c.isspace() for c in value):raise ValueError()
    except ValueError:
        raise ValueError('Укажите адрес: http://user:password@host:port или socks5h://host:port') from None
    return value

def configured():
    from dotenv import dotenv_values
    return dotenv_values(CONFIG,interpolate=False).get('OPENROUTER_PROXY','') or ''

def save(value):
    value=validate(value)
    fd,temporary=tempfile.mkstemp(prefix='.env.proxy.',dir=q.BASE)
    try:
        with os.fdopen(fd,'w') as f:f.write('OPENROUTER_PROXY='+json.dumps(value)+'\n')
        os.replace(temporary,CONFIG)
    finally:Path(temporary).unlink(missing_ok=True)

def public():
    value=configured()
    if not value:return {'configured':False,'address':None}
    parsed=urlsplit(value)
    host='['+parsed.hostname+']' if ':' in parsed.hostname else parsed.hostname
    return {'configured':True,'address':parsed.scheme+'://'+host+':'+str(parsed.port),'authenticated':parsed.username is not None}

def request(method,url,**kwargs):
    if urlsplit(url).hostname!='openrouter.ai' or urlsplit(url).scheme!='https':
        raise ValueError('OpenRouter transport only accepts HTTPS OpenRouter URLs')
    proxy=configured()
    with requests.Session() as session:
        session.trust_env=False
        # A broken configured proxy must fail rather than retry via the server IP.
        return session.request(method,url,proxies={'http':proxy,'https':proxy} if proxy else {},**kwargs)

def get(url,**kwargs):return request('GET',url,**kwargs)
def post(url,**kwargs):return request('POST',url,**kwargs)
