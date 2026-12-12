"""Run browser acceptance against a disposable Compose project, never user volumes."""
import argparse
from collections import deque
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def test_networks(directory, project, names):
    """Reserve small bridges for this test project, including on crowded Docker hosts."""
    ids = subprocess.check_output(['docker', 'network', 'ls', '-q'], text=True).split()
    subnets = subprocess.run(['docker', 'network', 'inspect', '-f',
                              '{{range .IPAM.Config}}{{println .Subnet}}{{end}}', *ids],
                             capture_output=True, text=True, check=True).stdout.split()
    if shutil.which('ip'):
        routes = json.loads(subprocess.check_output(['ip', '-j', '-4', 'route'], text=True))
        subnets.extend(r['dst'] for r in routes if r.get('dst') not in (None, 'default', '0.0.0.0/0'))
    occupied = [ipaddress.ip_network(value, strict=False) for value in subnets if ':' not in value]
    seed = int.from_bytes(hashlib.sha256(project.encode()).digest()[:4])
    for pool in map(ipaddress.ip_network, ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']):
        if any(pool.subnet_of(network) for network in occupied):
            continue
        count = pool.num_addresses // 256
        for offset in range(count):
            start = int(pool.network_address) + (seed + offset) % count * 256
            block = ipaddress.ip_network((start, 24))
            if any(block.overlaps(network) for network in occupied):
                continue
            bridges = {name: {'ipam': {'config': [{'subnet': str(subnet)}]}}
                       for name, subnet in zip(names, block.subnets(new_prefix=28))}
            path = directory / 'compose-networks.json'
            path.write_text(json.dumps({'networks': bridges}))
            return path
    raise RuntimeError('No free private IPv4 range for the disposable test networks')


def release_images(directory, repository, revision):
    """Run the exact local images that will be pushed if the browser checks pass."""
    parts = {'api': 'api', 'mailer': 'api', 'worker': 'api', 'model-api': 'api',
             'media': 'media', 'providers': 'providers', 'web': 'web'}
    services = {service: {'image': f'{repository}:{part}-{revision}', 'pull_policy': 'never'}
                for service, part in parts.items()}
    path = directory / 'compose-images.json'
    path.write_text(json.dumps({'services': services}))
    return path


def main():
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument('--images', nargs=2, metavar=('REPOSITORY', 'REVISION'))
    options, playwright_args = parser.parse_known_args()
    playwright = ['npx', 'playwright', 'test', *playwright_args]
    if os.environ.get('TEST_BASE_URL'):
        if options.images:
            parser.error('Cannot verify release images against an external TEST_BASE_URL')
        return subprocess.call(playwright, cwd=ROOT)
    project = f'lecturevault-tests-{os.getpid()}'
    port, mail_port = free_port(), free_port()
    origin = f'http://127.0.0.1:{port}'
    env = {**{k: v for k, v in os.environ.items() if not k.startswith('LV_SHARED_LLM_')},
           'LECTUREVAULT_PORT': str(port), 'LECTUREVAULT_MAIL_PORT': str(mail_port),
           'LV_MAILPIT_URL': f'http://127.0.0.1:{mail_port}', 'LV_PUBLIC_URL': origin, 'TEST_BASE_URL': origin,
           'LV_ENV': 'test', 'LV_MOCK_SECONDS': '4', 'LV_E2E_ISOLATED': '1', 'LV_STT_PROVIDER': 'local',
           'LV_SMTP_HOST': 'mailpit', 'LV_SMTP_PORT': '1025', 'LV_SMTP_TLS': 'none', 'LV_SMTP_USER': '',
           'LV_SMTP_PASSWORD_FILE': '', 'LV_MAIL_FROM': 'LectureVault <noreply@localhost>', 'COMPOSE_BAKE': 'false'}
    directory = ROOT / 'test-results' / project
    directory.mkdir(parents=True, exist_ok=True)
    networks = test_networks(directory, project, ['private', 'accounts', 'processing', 'frontend', 'mail', 'provider-egress'])
    command = ['docker', 'compose', '--env-file', '/dev/null', '-p', project, '-f', 'compose.yaml',
               '-f', 'tests/compose.models.yaml', '-f', str(networks)]
    if options.images:
        command.extend(['-f', str(release_images(directory, *options.images))])
    build = '--no-build' if options.images else '--build'
    cleanup = [] if options.images else ['--rmi', 'local']
    log = directory / 'compose.log'
    try:
        with log.open('w') as output:
            subprocess.run([*command, 'up', '-d', build, '--wait', '--wait-timeout', '180'], cwd=ROOT, env=env,
                           stdout=output, stderr=subprocess.STDOUT, check=True)
        for _ in range(40):
            try:
                with urllib.request.urlopen(env['TEST_BASE_URL'] + '/api/health', timeout=2) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(.5)
        else:
            print('The test instance did not pass /api/health', file=sys.stderr)
            return 1
        return subprocess.call(playwright, cwd=ROOT, env=env)
    except subprocess.CalledProcessError:
        print(f'Compose failed. See {log}', file=sys.stderr)
        if os.environ.get('GITHUB_ACTIONS') == 'true':
            with log.open(errors='replace') as output:
                sys.stderr.writelines(deque(output, maxlen=40))
        return 1
    finally:
        # Only resources labelled with this new, process-specific project name.
        subprocess.run([*command, 'down', '--volumes', *cleanup], cwd=ROOT, env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == '__main__':
    raise SystemExit(main())
