"""Durable FIFO, shared by the web process and a single independent worker."""
import contextlib, datetime, json, os, sqlite3, time, uuid
from pathlib import Path
BASE=Path(os.environ.get('TIMECODER_BASE',Path(__file__).resolve().parent))
DB=BASE/'queue_v2.sqlite3'
TERMINAL=('complete','needs_review','failed')
MAX_PENDING=10

@contextlib.contextmanager
def connection():
    c=sqlite3.connect(DB,timeout=10);c.row_factory=sqlite3.Row
    try:
        c.execute('PRAGMA busy_timeout=10000');yield c;c.commit()
    except BaseException:c.rollback();raise
    finally:c.close()

def init():
    BASE.mkdir(parents=True,exist_ok=True)
    with connection() as c:
        c.execute('PRAGMA journal_mode=WAL')
        c.execute('BEGIN IMMEDIATE')
        c.execute('CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, source TEXT, local_path TEXT, title TEXT, state TEXT, created REAL, updated REAL, error TEXT, progress TEXT NOT NULL DEFAULT "{}", artifacts TEXT NOT NULL DEFAULT "{}", reviews TEXT NOT NULL DEFAULT "[]")')
        if 'owner_id' not in [r[1] for r in c.execute('PRAGMA table_info(jobs)')]:
            c.execute('ALTER TABLE jobs ADD COLUMN owner_id INTEGER')
        if 'display_title' not in [r[1] for r in c.execute('PRAGMA table_info(jobs)')]:
            c.execute('ALTER TABLE jobs ADD COLUMN display_title TEXT')
        c.execute('CREATE TABLE IF NOT EXISTS job_notes(job_id TEXT,user_id INTEGER,note TEXT NOT NULL,PRIMARY KEY(job_id,user_id))')
        c.execute('CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, payload TEXT)')
        c.execute('CREATE INDEX IF NOT EXISTS events_job ON events(job_id,seq)')
        c.execute('CREATE TABLE IF NOT EXISTS worker_health(id INTEGER PRIMARY KEY, updated REAL)')

def heartbeat():
    with connection() as c:c.execute('INSERT OR REPLACE INTO worker_health VALUES(1,?)',(time.time(),))
def healthy():
    with connection() as c:r=c.execute('SELECT updated FROM worker_health WHERE id=1').fetchone()
    return bool(r and time.time()-r[0]<90)

def _event(c,jid,data):
    c.execute('INSERT INTO events(job_id,payload) VALUES(?,?)',(jid,json.dumps(dict(data,ts=int(time.time())),ensure_ascii=False)))

def create(source,local_path=None,title=None,jid=None,owner_id=None,db=None):
    jid=jid or uuid.uuid4().hex[:12];now=time.time()
    with (contextlib.nullcontext(db) if db is not None else connection()) as c:
        if db is None:c.execute('BEGIN IMMEDIATE')
        count=c.execute("SELECT count(*) FROM jobs WHERE state NOT IN ('complete','needs_review','failed')").fetchone()[0]
        if count>=MAX_PENDING:raise ValueError('В очереди уже 10 задач. Дождитесь завершения одной из них.')
        c.execute('INSERT INTO jobs(id,source,local_path,title,state,created,updated,owner_id) VALUES(?,?,?,?,?,?,?,?)',(jid,source,local_path,title or source,'queued',now,now,owner_id))
        _event(c,jid,{'type':'status','status':'queued'})
        result=public(c.execute('SELECT * FROM jobs WHERE id=?',(jid,)).fetchone())
    return result

def public(r):
    if r is None:return None
    d=dict(r)
    for f in ['progress','artifacts','reviews']:d[f]=json.loads(d[f])
    d.update(job_id=d['id'],url=d['source'],engine='v2',finished=d['state'] in TERMINAL,has_result=bool(d['artifacts']),created_at=datetime.datetime.fromtimestamp(d['created'],datetime.timezone(datetime.timedelta(hours=3))).strftime('%d.%m.%Y %H:%M'))
    return d

def get(jid):
    with connection() as c:return public(c.execute('SELECT * FROM jobs WHERE id=?',(jid,)).fetchone())
def listing():
    with connection() as c:return [public(r) for r in c.execute('SELECT * FROM jobs ORDER BY created DESC')]
def events(jid,after=0):
    with connection() as c:return [dict(json.loads(r['payload']),seq=r['seq']) for r in c.execute('SELECT * FROM events WHERE job_id=? AND seq>? ORDER BY seq',(jid,after))]

def update(jid,**fields):
    allowed={'title','local_path','state','error','progress','artifacts','reviews'}
    assert set(fields)<=allowed
    for f in ['progress','artifacts','reviews']:
        if f in fields:fields[f]=json.dumps(fields[f],ensure_ascii=False)
    fields['updated']=time.time()
    with connection() as c:
        c.execute('UPDATE jobs SET '+','.join(k+'=?' for k in fields)+' WHERE id=?',(*fields.values(),jid))
        if 'state' in fields:_event(c,jid,{'type':'status','status':fields['state']})

def recover():
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        rows=c.execute("SELECT id FROM jobs WHERE state NOT IN ('queued','complete','needs_review','failed')").fetchall()
        for r in rows:
            c.execute("UPDATE jobs SET state='queued',updated=? WHERE id=?",(time.time(),r[0]));_event(c,r[0],{'type':'log','message':'Обработка продолжится после перезапуска'})

def claim():
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        r=c.execute("SELECT id FROM jobs WHERE state='queued' ORDER BY created LIMIT 1").fetchone()
        if not r:return None
        c.execute("UPDATE jobs SET state='preparing',error=NULL,updated=? WHERE id=?",(time.time(),r[0]));_event(c,r[0],{'type':'status','status':'preparing'})
    return get(r[0])

def retry(jid):
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        if c.execute("SELECT count(*) FROM jobs WHERE state NOT IN ('complete','needs_review','failed')").fetchone()[0]>=MAX_PENDING:raise ValueError('Очередь заполнена')
        result=c.execute("UPDATE jobs SET state='queued',error=NULL,updated=? WHERE id=? AND state='failed'",(time.time(),jid))
        if not result.rowcount:raise ValueError('Повторный запуск доступен только после ошибки')
        _event(c,jid,{'type':'status','status':'queued'})

def delete(jid):
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        r=c.execute('SELECT state FROM jobs WHERE id=?',(jid,)).fetchone()
        if not r:return False
        if r[0] not in TERMINAL+('queued',):raise ValueError('Задача обрабатывается. Удаление доступно после завершения.')
        c.execute('DELETE FROM jobs WHERE id=?',(jid,));c.execute('DELETE FROM events WHERE job_id=?',(jid,));c.execute('DELETE FROM job_notes WHERE job_id=?',(jid,))
    return True


def history(jid):
    job=get(jid)
    if not job:return []
    rows=events(jid);result=[]
    for row in rows:
        if row.get('type')=='status':
            if result and result[-1]['state']==row['status']:continue
            result.append({'state':row['status'],'started':row['ts']})
        elif row.get('type')=='log' and 'перезапуска' in row.get('message',''):
            result.append({'state':'recovered','started':row['ts']})
    now=time.time()
    for i,row in enumerate(result):
        end=result[i+1]['started'] if i+1<len(result) else (row['started'] if row['state'] in TERMINAL else now)
        row['seconds']=0 if row['state'] in TERMINAL else max(0,int(end-row['started']))
        row['active']=i==len(result)-1 and not job['finished']
    return result
