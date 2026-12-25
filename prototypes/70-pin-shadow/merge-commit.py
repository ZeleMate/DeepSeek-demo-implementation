# A secret that exists only in a merge commit (#71). Synthetic tokens.
# usage: python3 -I merge-commit.py <new empty dir>
import os,subprocess as s,sys,json,random,string
T=sys.argv[1]; r=random.Random(9); tok=lambda:'gh'+'p_'+''.join(r.choice(string.ascii_letters+string.digits) for _ in range(36))
E=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_AUTHOR_NAME='t',GIT_AUTHOR_EMAIL='t@example.com',GIT_COMMITTER_NAME='t',GIT_COMMITTER_EMAIL='t@example.com')
R=T+'/repo'; g=lambda *a:s.run(a,cwd=R if os.path.isdir(R) else T,env=E,capture_output=True,text=True)
g('git','init','-q','-b','main',R); w=lambda f,t:open(R+'/'+f,'w').write(t)
w('a','1\n'); g('git','add','-A'); g('git','commit','-qm','a'); g('git','checkout','-qb','side'); w('b','1\n'); g('git','add','-A'); g('git','commit','-qm','b')
g('git','checkout','-q','main'); w('c','t='+tok()+'\n'); g('git','add','-A'); g('git','commit','-qm','c')
g('git','merge','-q','--no-commit','--no-ff','side'); w('merge.txt','t='+tok()+'\n'); g('git','add','-A'); g('git','commit','-qm','m'); g('git','clone','-q','--mirror','--no-local',R,T+'/m.git')
for o in ['--full-history --all --text','--full-history --all --text --diff-merges=remerge','--full-history --all --text --diff-merges=first-parent']:
    p=g('gitleaks','git',T+'/m.git','--log-opts='+o,'--no-banner','-f','json','-r','-'); print(o,p.returncode,[(x['File'],x['Fingerprint'][:7]) for x in json.loads(p.stdout or '[]')])
