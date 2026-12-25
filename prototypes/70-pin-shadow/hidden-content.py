# What a scanned repo can hide from gitleaks, and the options that find it (#71). Synthetic tokens.
# usage: python3 -I hidden-content.py <new empty dir>
import os,subprocess as s,sys,json,random,string
T=sys.argv[1]; r=random.Random(7); tok=lambda:'gh'+'p_'+''.join(r.choice(string.ascii_letters+string.digits) for _ in range(36))
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_AUTHOR_NAME='t',GIT_AUTHOR_EMAIL='t@example.com',GIT_COMMITTER_NAME='t',GIT_COMMITTER_EMAIL='t@example.com')
g=lambda *a,cwd=None,env=E:s.run(a,cwd=cwd,env=env,capture_output=True,text=True)
R=T+'/repo'; g('git','init','-q',R)
open(R+'/plain.txt','w').write('t='+tok()+'\n'); open(R+'/hid.txt','w').write('t='+tok()+'\n'); open(R+'/nul.txt','w').write('\0t='+tok()+'\n')
open(R+'/enc.txt','w').write('t='+tok()+' # gitleaks:'+'allow\n'); open(R+'/.gitattributes','w').write('hid.txt -diff\n')
g('git','add','-A',cwd=R); print(g('git','commit','-qm','x',cwd=R).stderr)
g('git','clone','-q','--mirror','--no-local',R,T+'/m.git')
open(T+'/c.toml','w').write('[extend]\nuseDefault = true\n')
def scan(label,args,env=E,cwd=None):
    p=g('gitleaks',*args,'--ignore-gitleaks-allow','-c',T+'/c.toml','--no-banner','-f','json','-r','-',env=env,cwd=cwd)
    try: f=sorted(x['File'] for x in json.loads(p.stdout or '[]'))
    except Exception as e: f=[repr(e),p.stderr[-200:]]
    print(label,p.returncode,f)
empty=g('git','hash-object','-t','tree','/dev/null',cwd=R).stdout.strip()
scan('repo plain',['git',R]); scan('mirror',['git',T+'/m.git'])
scan('mirror --text',['git',T+'/m.git','--log-opts=--all --text'])
scan('mirror empty attr',['git',T+'/m.git'],env=dict(E,GIT_ATTR_SOURCE=empty))
scan('mirror --text empty attr',['git',T+'/m.git','--log-opts=--all --text'],env=dict(E,GIT_ATTR_SOURCE=empty))
scan('dir',['dir','.'],cwd=R); print(g('git','--version').stdout)
