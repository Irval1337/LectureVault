"""Production-overlay acceptance with local TLS and authenticated STARTTLS SMTP.

Disposable volumes, a local speech/model service and a private test CA.
Run with .venv/bin/python tests/run_https.py.
"""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_e2e import ROOT, free_port, test_networks


def certificates(directory):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'LectureVault SMTP acceptance only')])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(days=1)).add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.DNSName('mailpit')]), critical=False).sign(key, hashes.SHA256()))
    (directory / 'smtp.crt').write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()


def main():
    project = f'lecturevault-https-{os.getpid()}'
    directory = ROOT / 'test-results' / f'https-{os.getpid()}'
    directory.mkdir(parents=True)
    private_key = certificates(directory)
    port, http_port, mail_port = free_port(), free_port(), free_port()
    origin = f'https://vault.test:{port}'
    caddy = (ROOT / 'deploy/Caddyfile').read_text().replace('    encode zstd gzip', '    tls internal\n    encode zstd gzip')
    (directory / 'Caddyfile').write_text(caddy)
    environment = {**os.environ, 'LV_DOMAIN': 'vault.test', 'LV_ACME_EMAIL': 'operator@example.com',
                   'LV_SUPPORT_EMAIL': 'support@example.com', 'LV_SMTP_HOST': 'mailpit', 'LV_SMTP_PORT': '1025',
                   'LV_SMTP_TLS': 'starttls', 'LV_SMTP_USER': 'smtp-acceptance', 'LV_MAIL_FROM': 'noreply@example.com',
                   'LV_SHARED_LLM_PROVIDER': 'compatible', 'LV_SHARED_LLM_BASE_URL': 'http://model-api:8091/v1',
                   'LV_SHARED_LLM_MODEL': 'local-free:v1', 'LV_SHARED_LLM_API_KEY': 'synthetic-shared-key',
                   'LV_SHARED_LLM_DAILY_LIMIT': '5', 'LV_SHARED_LLM_USER_DAILY_LIMIT': '1', 'LV_SHARED_LLM_IMAGES': '0',
                   'LV_STT_PROVIDER': 'openrouter', 'LV_STT_BASE_URL': 'http://model-api:8091/v1',
                   'LV_STT_MODEL': 'openai/whisper-large-v3-turbo', 'LV_STT_ALLOWED_EMAILS': '*',
                   'LV_STT_FORMAT': 'auto', 'LV_STT_BITRATE_KBPS': '64', 'LV_STT_CHUNK_SECONDS': '180',
                   'LV_STT_AMBIGUOUS_RETRIES': '1', 'COMPOSE_BAKE': 'false'}
    compose = f'''services:
  api:
    environment:
      LV_PUBLIC_URL: {origin}
    volumes:
      - smtp-test:/backups
  mailer:
    environment:
      LV_PUBLIC_URL: {origin}
      SSL_CERT_FILE: /test-certs/smtp.crt
    volumes:
      - {directory}:/test-certs:ro
  edge:
    ports: !override ["127.0.0.1:{port}:8443", "127.0.0.1:{http_port}:8080"]
    volumes:
      - {directory / 'Caddyfile'}:/etc/caddy/Caddyfile:ro
  mailpit:
    ports: !override ["127.0.0.1:{mail_port}:8025"]
    environment:
      MP_SMTP_TLS_CERT: /test-certs/smtp.crt
      MP_SMTP_TLS_KEY: /test-certs/smtp.key
      MP_SMTP_REQUIRE_STARTTLS: "true"
      MP_SMTP_AUTH_ACCEPT_ANY: "true"
      MP_DISABLE_VERSION_CHECK: "true"
    volumes:
      - smtp-test:/test-certs:ro
volumes:
  smtp-test:
'''
    (directory / 'compose.yaml').write_text(compose)
    network_file = test_networks(directory, project, ['private', 'accounts', 'processing', 'frontend', 'mail', 'provider-egress', 'ingress'])
    command = ['docker', 'compose', '--env-file', '/dev/null', '--profile', 'development', '-p', project,
               '-f', str(ROOT/'compose.yaml'), '-f', str(ROOT/'compose.prod.yaml'),
               '-f', str(ROOT/'tests/compose.models.yaml'), '-f', str(directory/'compose.yaml'), '-f', str(network_file)]
    def run(args, **kwargs):
        return subprocess.run([*command, *args], cwd=ROOT, env=environment, check=True, **kwargs)
    try:
        with (directory/'compose.log').open('w') as output:
            run(['build'], stdout=output, stderr=subprocess.STDOUT)
            run(['build', 'operator'], stdout=output, stderr=subprocess.STDOUT)
            for name, value in [('smtp-password', 'Synthetic SMTP acceptance password'), ('stt-key', 'synthetic-speech-key')]:
                run(['run', '--rm', '--no-deps', '-T', 'operator', name],
                    input=value + '\n', text=True, stdout=output, stderr=subprocess.STDOUT)
            setup = "import json,sys; from pathlib import Path; body=json.load(sys.stdin); Path('/backups/smtp.crt').write_text(body['cert']); key=Path('/backups/smtp.key'); key.write_text(body['key']); key.chmod(0o600)"
            run(['run', '--rm', '--no-deps', '-T', 'api', 'python', '-c', setup], input=json.dumps({'cert':(directory/'smtp.crt').read_text(),'key':private_key}).encode(), stdout=output, stderr=subprocess.STDOUT)
            run(['run', '--rm', '--no-deps', '-T', 'operator', 'check-config'], stdout=output, stderr=subprocess.STDOUT)
            run(['up', '-d', '--no-build', '--wait', '--wait-timeout', '180'], stdout=output, stderr=subprocess.STDOUT)
            run(['exec', '-T', 'media', 'sh', '-ec', 'test ! -e /opt/models/ggml-base.bin && test ! -e /opt/whisper/bin/whisper-cli && command -v ffmpeg && command -v pdftotext'], stdout=output, stderr=subprocess.STDOUT)
            for service in ('api', 'worker', 'media'):
                run(['exec', '-T', service, 'sh', '-ec', 'test ! -e /secrets/stt/api-key && test ! -e /run/lv-stt/api-key && test -z "$LV_SHARED_LLM_API_KEY"'], stdout=output, stderr=subprocess.STDOUT)
            isolation = '''from pathlib import Path
import os, subprocess, sys, tempfile
from runner.provider import cli_arguments
assert os.environ['LV_SHARED_LLM_API_KEY'] == 'synthetic-shared-key'
_, cli_env, _ = cli_arguments('5a21857e-b777-441a-9999-7c9c5a94d222', ['codex', '--version'])
assert 'LV_SHARED_LLM_API_KEY' not in cli_env
key = Path("/run/lv-stt/api-key")
assert key.read_text() == "synthetic-speech-key"
with tempfile.TemporaryDirectory() as root:
    paths = [Path(root) / name for name in ("home", "work", "tmp")]
    for path in paths:
        path.mkdir()
    check = "from pathlib import Path\\ntry: Path('/run/lv-stt/api-key').read_bytes()\\nexcept PermissionError: pass\\nelse: raise SystemExit('CLI can read speech key')"
    subprocess.run([sys.executable, "-m", "runner.sandbox", *paths, sys.executable, "-c", check], check=True)
'''
            run(['exec', '-T', 'providers', 'python', '-'], input=isolation, text=True, stdout=output, stderr=subprocess.STDOUT)
        javascript = r'''
import { chromium, expect, request } from '@playwright/test';
import { checkSpeech } from '../../tests/https-speech.mjs';
import { readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const cache = join(homedir(), '.cache/ms-playwright');
const executablePath = process.env.CHROMIUM_PATH || readdirSync(cache).filter(n => /^chromium-\d+$/.test(n)).sort().reverse().flatMap(n => [join(cache,n,'chrome-linux64/chrome'),join(cache,n,'chrome-linux/chrome')]).find(existsSync);
const browser = await chromium.launch({executablePath, args:['--host-resolver-rules=MAP vault.test 127.0.0.1', '--no-proxy-server']});
try {
 const context = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:1440,height:1000}, locale:'ru-RU'});
 const page = await context.newPage();
 const redirect = await context.request.get(process.env.HTTP_ORIGIN+'/register?smoke=1', {headers:{Host:'vault.test'}, maxRedirects:0});
 expect(redirect.status()).toBe(308);
 expect(redirect.headers().location).toBe('https://vault.test/register?smoke=1');
 page.on('requestfailed', r=>console.log('requestfailed', r.method(),new URL(r.url()).pathname,r.failure()?.errorText));
 const email = `https-${Date.now()}@example.com`;
 for(let attempt=0; ; attempt++) {
   try { await page.goto(process.env.HTTPS_ORIGIN+'/register'); break; }
   catch(error) {
     if(attempt>=4 || !/ERR_NETWORK_CHANGED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_CLOSED/.test(String(error))) throw error;
     await page.waitForTimeout(500);
   }
 }
 await page.getByLabel('Имя',{exact:true}).fill('HTTPS acceptance');
 await page.getByLabel('Email',{exact:true}).fill(email);
 await page.getByLabel('Пароль',{exact:true}).fill('A secure HTTPS acceptance password');
 await page.getByLabel('Повторите пароль').fill('A secure HTTPS acceptance password');
 await page.getByRole('button',{name:'Создать аккаунт',exact:true}).click();
 await expect(page.getByRole('heading',{name:'Подтвердите email',exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:/Отправить повторно через/})).toBeDisabled();
 const mailbox = await request.newContext(); let link;
 await expect.poll(async()=>{
   const list = await (await mailbox.get(process.env.MAIL_ORIGIN+'/api/v1/messages')).json();
   for(const m of list.messages??[]) if(m.To.some(t=>t.Address===email)) {
     const body = await (await mailbox.get(process.env.MAIL_ORIGIN+'/api/v1/message/'+m.ID)).json();
     link = body.Text.match(/https:\/\/[^\s]+\/verify-email#token=[A-Za-z0-9_-]+/)?.[0];
     if(link) return true;
   } return false;
 },{timeout:30000}).toBe(true);
 expect(link.startsWith(process.env.HTTPS_ORIGIN+'/')).toBe(true);
 await page.goto(link);
 const confirmEmail = page.getByRole('button',{name:'Подтвердить email',exact:true});
 await expect(confirmEmail).toBeEnabled();
 await confirmEmail.click();
 await expect(page.getByRole('heading',{name:'Нет категорий',exact:true})).toBeVisible();
 const cookie = (await context.cookies()).find(c=>c.name==='__Host-lv_session');
 expect(cookie?.secure).toBe(true); expect(cookie?.httpOnly).toBe(true); expect(cookie?.sameSite).toBe('Strict'); expect(cookie?.path).toBe('/');
 const status = await page.evaluate(async()=>{
   const opts={method:'POST',headers:{'X-LectureVault':'1','Content-Type':'application/json'}};
   const course=await fetch('/api/courses',{...opts,body:JSON.stringify({title:'HTTPS course',workspace:'personal'})});
   if(course.status!==201) throw new Error(await course.text());
   const cid=(await course.json()).id;
   const response=await fetch('/api/notes',{...opts,body:JSON.stringify({courseId:cid})});
   const n=await response.json();
   const save=await fetch('/api/notes/'+n.id,{...opts,method:'PATCH',body:JSON.stringify({title:'HTTPS note',markdown:'## TLS and SMTP verified',revision:n.revision})});
   return {status:save.status,id:n.id};
 });
 expect(status.status).toBe(200);
 await page.goto(process.env.HTTPS_ORIGIN+'/notes/'+status.id);
 await expect(page.locator('.quartz-reader article')).toContainText('TLS and SMTP verified');
 await page.reload(); await expect(page.locator('.quartz-reader article')).toContainText('TLS and SMTP verified');
 await page.screenshot({path:process.env.HTTPS_SHOT,animations:'disabled'});
 const headers=await page.evaluate(async()=>Object.fromEntries((await fetch('/api/health')).headers));
 expect(headers['strict-transport-security']).toContain('max-age=31536000');
 expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
 const oversized = await page.evaluate(async()=>{
   const stream = new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(JSON.stringify({name:'x'.repeat(7*1024*1024)})));controller.close();}});
   return (await fetch('/api/auth/profile',{method:'PATCH',headers:{'X-LectureVault':'1','Content-Type':'application/json'},body:stream,duplex:'half'})).status;
 });
 expect(oversized).toBe(413);  // Ingress also bounds chunked JSON before API parsing.
 await checkSpeech(page);
 await page.evaluate(()=>fetch('/api/auth/logout',{method:'POST',headers:{'X-LectureVault':'1'}}));
 await page.reload(); await expect(page.getByRole('heading',{name:'Вход',exact:true})).toBeVisible();
 console.log('PASS: production overlay, Caddy HTTPS, authenticated STARTTLS SMTP, registration/verification, Secure HttpOnly __Host cookie, manual note/save/reload/logout, HSTS/CSP. Local test certificates only.');
 await mailbox.dispose(); await context.close();
} finally { await browser.close(); }
'''
        script = directory/'browser.mjs'; script.write_text(javascript)
        result = subprocess.call(['node', str(script)], cwd=ROOT, env={**environment,'HTTPS_ORIGIN':origin,'HTTP_ORIGIN':f'http://127.0.0.1:{http_port}','MAIL_ORIGIN':f'http://127.0.0.1:{mail_port}','HTTPS_SHOT':str(directory/'reader-https.png')})
        if result:
            return result
        logs = run(['logs', '--no-color', '--no-log-prefix', 'worker'], capture_output=True, text=True).stdout
        events = [json.loads(line) for line in logs.splitlines() if line.startswith('{')]
        attempts = [event for event in events if event.get('event') == 'stt_chunk' and event['attempt']]
        assert [(e['attempt'], e['http_status']) for e in attempts] == [(1, 429), (2, 200)]
        assert all(e['format'] == 'mp3' and 21000 < e['payload_bytes'] < 25000 and e['body_sent'] for e in attempts)
        assert all(e[k] is not None for e in attempts for k in ('connect_ms', 'send_ms', 'wait_ms', 'total_ms'))
        assert not any(value in logs for value in ('synthetic-speech-key', 'Authorization', 'Тестовая расшифровка'))
        print('PASS: worker emitted safe per-attempt JSON timings, one retry and no duplicate STT requests.')
        with (directory/'compose.log').open('a') as output:
            run(['stop'],stdout=output,stderr=subprocess.STDOUT)
            run(['run','--rm','-T','--no-deps','-e','TMPDIR=/backups','api','python','-m','backend.manage','backup','--output','/backups/snapshot.tar.gz'],stdout=output,stderr=subprocess.STDOUT)
            restored = ['run','--rm','-T','--no-deps','-e','TMPDIR=/backups','-e','LV_DATA=/backups/restored/data','-e','LV_JOBS=/backups/restored/jobs','-e','LV_SECRETS=/backups/restored/secrets','api','python']
            run([*restored,'-m','backend.manage','restore','--input','/backups/snapshot.tar.gz'],stdout=output,stderr=subprocess.STDOUT)
            verification = "import os; from backend.config import Settings; from backend.db import connect; s=Settings(); c=connect(s); db=c.__enter__(); assert os.geteuid()==10001; assert db.execute('SELECT 1 FROM notes WHERE markdown=?', ('## TLS and SMTP verified',)).fetchone(); assert db.execute('SELECT count(*) FROM sessions').fetchone()[0]==0; assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'; c.__exit__(None,None,None)"
            run([*restored,'-c',verification],stdout=output,stderr=subprocess.STDOUT)
        print('PASS: non-root operator backup and restore preserve the note and remove sessions in new empty storage.')
        return 0
    except subprocess.CalledProcessError:
        print(f'HTTPS acceptance failed. See {directory}/compose.log', file=sys.stderr)
        return 1
    finally:
        subprocess.run([*command,'--profile','maintenance','down','--volumes','--rmi','local'],cwd=ROOT,env=environment,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)


if __name__ == '__main__':
    raise SystemExit(main())
