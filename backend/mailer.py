"""Durable email outbox. One-time links are encrypted at rest and never logged."""
import hashlib
import json
import logging
import os
import smtplib
import ssl
import time
from email.message import EmailMessage
from html import escape
from pathlib import Path

from cryptography.fernet import InvalidToken

from .config import Settings
from .db import auth_cipher as cipher, connect, now, uid

log = logging.getLogger('lecturevault.mailer')
MAX_ATTEMPTS = 8


def enqueue(settings, db, recipient, purpose, token=''):
    if token:
        for row in db.execute('SELECT id,payload FROM mail_outbox WHERE recipient=? AND sent_at IS NULL AND payload!=?', (recipient, '')):
            try:
                old = json.loads(cipher(settings).decrypt(row['payload'].encode()))
            except (InvalidToken, ValueError):
                # An unreadable old envelope cannot be delivered and must not block a fresh one.
                db.execute('DELETE FROM mail_outbox WHERE id=?', (row['id'],))
                continue
            if old.get('purpose') == purpose:
                db.execute('DELETE FROM mail_outbox WHERE id=?', (row['id'],))
    payload = cipher(settings).encrypt(json.dumps({'purpose': purpose, 'token': token}).encode()).decode()
    db.execute('INSERT INTO mail_outbox(id,recipient,payload,created_at) VALUES (?,?,?,?)', (uid(), recipient, payload, now()))


def compose_message(settings, recipient, purpose, token):
    if purpose == 'verify':
        subject = 'Подтвердите email в LectureVault'
        title = 'Подтвердите почту'
        intro = 'Остался один шаг до вашей библиотеки. Подтвердите адрес, чтобы начать работать с конспектами.'
        action, path = 'Подтвердить email', '/verify-email#token=' + token
        detail = 'Ссылка действует 24 часа.'
    elif purpose == 'reset':
        subject = 'Восстановление доступа к LectureVault'
        title = 'Новый пароль'
        intro = 'Мы получили запрос на восстановление доступа к вашему аккаунту. Задайте новый пароль по ссылке ниже.'
        action, path = 'Задать пароль', '/reset-password#token=' + token
        detail = 'Ссылка действует 30 минут.'
    else:
        subject = 'Пароль LectureVault изменён'
        title = 'Пароль изменён'
        intro = 'Если вы сами сменили пароль, всё готово. Если это сделали не вы, сразу восстановите доступ к аккаунту.'
        action, path = 'Восстановить доступ', '/forgot-password'
        detail = 'Не сообщайте никому свой пароль и ссылки для входа.'

    if purpose in ('verify', 'reset'):
        detail += ' Если писем несколько, откройте последнее.'
        footer = 'Не запрашивали это письмо? Просто проигнорируйте его.'
    else:
        footer = 'Вы получили это уведомление для защиты вашего аккаунта.'
    link = settings.public_url + path
    message = EmailMessage()
    message['From'] = settings.mail_from
    message['To'] = recipient
    message['Subject'] = subject
    message.set_content(f'{title}\n\n{intro}\n{action}\n{link}\n\n{detail}\n\n{footer}\nLectureVault\n')
    url = escape(link)
    message.add_alternative(f"""<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{subject}</title></head>
<body style="margin:0;background:#f2f3f5;font-family:Arial,sans-serif;color:#1c2330">
<div style="display:none;max-height:0;overflow:hidden">{intro}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;text-align:left">
<tr><td bgcolor="#1c2026" style="border-radius:16px 16px 0 0;padding:22px 28px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td valign="middle" bgcolor="#111b2a" style="padding:7px;border-radius:8px">
<table role="presentation" cellpadding="0" cellspacing="0" style="font-size:0;line-height:0">
<tr><td width="15" height="15" style="border-left:3px solid #80adce;border-bottom:3px solid #80adce" valign="top" align="right">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td width="3" height="9" style="border-left:3px solid #80adce;border-bottom:3px solid #80adce"></td>
<td width="3" style="border-bottom:3px solid #80adce" valign="top"><div style="background:#80adce;height:6px"></div></td>
</tr></table></td></tr></table></td>
<td style="color:#fff;font-size:18px;font-weight:bold;letter-spacing:-.4px;padding-left:10px">LectureVault</td>
</tr></table></td></tr>
<tr><td bgcolor="#ffffff" style="padding:32px 28px 26px;border-radius:0 0 16px 16px">
<h1 style="font-size:26px;line-height:1.2;letter-spacing:-.6px;margin:0 0 16px">{title}</h1>
<p style="color:#454d5c;font-size:16px;line-height:1.55;margin:0 0 24px">{intro}</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#e6c88f" style="border-radius:8px">
<a href="{url}" style="display:inline-block;color:#1c2026;text-decoration:none;font-size:15px;line-height:20px;font-weight:bold;padding:14px 22px">{action} &nbsp;→</a>
</td></tr></table>
<p style="color:#5d6674;font-size:14px;line-height:1.5;margin:18px 0 24px">{detail}</p>
<div style="border-top:1px solid #e6e8ed;padding-top:20px;color:#5d6674;font-size:13px;line-height:1.55">
Если кнопка не работает, скопируйте ссылку в браузер.<br>
<a href="{url}" style="color:#345b80;word-break:break-all;overflow-wrap:anywhere">{url}</a></div>
</td></tr><tr><td style="padding:20px 20px 0;text-align:center;color:#646c78;font-size:13px;line-height:1.6">{footer}</td></tr>
</table></td></tr></table></body></html>""", subtype='html')
    return message


def send(settings, row):
    payload = json.loads(cipher(settings).decrypt(row['payload'].encode()))
    purpose = payload['purpose']
    if purpose in ('verify', 'reset'):
        digest = hashlib.sha256(payload['token'].encode()).hexdigest()
        with connect(settings) as db:
            if not db.execute('SELECT 1 FROM auth_tokens WHERE digest=? AND expires>?', (digest, now())).fetchone():
                db.execute('DELETE FROM mail_outbox WHERE id=?', (row['id'],))
                return False
    message = compose_message(settings, row['recipient'], purpose, payload['token'])
    password = Path(settings.smtp_password_file).read_text() if settings.smtp_password_file else ''
    client = smtplib.SMTP_SSL if settings.smtp_tls == 'ssl' else smtplib.SMTP
    kwargs = {'host': settings.smtp_host, 'port': settings.smtp_port, 'timeout': 20}
    if settings.smtp_tls == 'ssl':
        kwargs['context'] = ssl.create_default_context()
    with client(**kwargs) as smtp:
        if settings.smtp_tls == 'starttls':
            smtp.starttls(context=ssl.create_default_context())
        if settings.smtp_user:
            smtp.login(settings.smtp_user, password)
        smtp.send_message(message)


def deliver_one(settings):
    with connect(settings) as db:
        db.execute('BEGIN IMMEDIATE')
        cutoff = now() - 7 * 86400_000
        db.execute('DELETE FROM mail_outbox WHERE sent_at<? OR (attempts>=? AND created_at<?)',
                   (cutoff, MAX_ATTEMPTS, cutoff))
        db.execute("UPDATE mail_outbox SET payload='' WHERE attempts>=? AND payload!=''", (MAX_ATTEMPTS,))
        db.execute('UPDATE mail_outbox SET claimed_at=NULL WHERE claimed_at<?', (now() - 120_000,))
        row = db.execute('''SELECT * FROM mail_outbox WHERE sent_at IS NULL AND attempts<?
                            AND claimed_at IS NULL AND next_attempt<=? ORDER BY created_at LIMIT 1''',
                         (MAX_ATTEMPTS, now())).fetchone()
        if not row:
            return False
        db.execute('UPDATE mail_outbox SET claimed_at=? WHERE id=?', (now(), row['id']))
    try:
        if send(settings, row) is False:
            return True
    except Exception as exc:
        # SMTP replies may contain addresses or one-time links. Log only the failure category.
        rejected = isinstance(exc, smtplib.SMTPDataError) and exc.smtp_code == 554
        attempts = MAX_ATTEMPTS if rejected else row['attempts'] + 1
        exhausted = attempts >= MAX_ATTEMPTS
        retry_at = 0 if exhausted else now() + min(300, 2 ** (attempts + 1)) * 1000
        with connect(settings) as db:
            db.execute("""UPDATE mail_outbox SET attempts=?, next_attempt=?, claimed_at=NULL,
                          payload=CASE WHEN ? THEN '' ELSE payload END WHERE id=?""",
                       (attempts, retry_at, exhausted, row['id']))
        if rejected:
            log.warning('message=%s smtp_rejected code=554', row['id'])
        else:
            log.warning('message=%s delivery_failed attempts=%s', row['id'], attempts)
    else:
        with connect(settings) as db:
            db.execute("UPDATE mail_outbox SET sent_at=?,payload='',claimed_at=NULL WHERE id=?", (now(), row['id']))
        log.info('message=%s delivered', row['id'])
    return True


def main():
    if os.geteuid() == 0:
        raise SystemExit('Mailer must run as a non-root user')
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    settings = Settings()
    while True:
        delivered = deliver_one(settings)
        Path('/tmp/lecturevault-heartbeat').touch()
        if not delivered:
            time.sleep(1)


if __name__ == '__main__':
    main()
