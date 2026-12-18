#!/usr/bin/env node
'use strict';

/**
 * Capture Bambu Lab printer MQTT messages (report payloads) via LAN or Bambu Cloud.
 *
 * Intended for collecting a real status dump for model support (e.g. P3C).
 * Writes every received message as one JSON object per line (JSONL).
 *
 * Run from this repo (uses installed `mqtt` and `axios` dependencies).
 *
 * LAN:
 *   node scripts/mqtt-dump.js --host <IP> --serial <SERIAL> --access-code-file <FILE> --out dump.jsonl
 *
 * Cloud (password login, password read from file/stdin to avoid shell history):
 *   node scripts/mqtt-dump.js --cloud --email <MAIL> --serial <SERIAL> --password-file <FILE> --out dump.jsonl
 *
 * Cloud (existing access token / e-mail code):
 *   node scripts/mqtt-dump.js --cloud --email <MAIL> --serial <SERIAL> --token-file <FILE>
 *   node scripts/mqtt-dump.js --cloud --email <MAIL> --serial <SERIAL> --verify-code-file <FILE>
 *
 * Notes:
 * - Secrets are never printed. Pass them via *-file arguments (or env vars pointing to files).
 * - Output may contain personal data (serial, printer name, file names). Review before sharing.
 */
const fs = require('node:fs');
const path = require('node:path');
const mqtt = require('mqtt');

function getArg(name, envName) {
    const idx = process.argv.indexOf(`--${name}`);
    if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
        return process.argv[idx + 1];
    }
    return process.env[envName] || '';
}
function hasFlag(name) {
    return process.argv.includes(`--${name}`);
}
function readSecretFile(filePath) {
    if (!filePath) return '';
    return fs.readFileSync(filePath, 'utf8').trim();
}
function usage() {
    console.log(`Usage:
  LAN:
    node scripts/mqtt-dump.js --host <ip> --serial <SERIAL> --access-code-file <file> [options]

  Cloud:
    node scripts/mqtt-dump.js --cloud --email <mail> --serial <SERIAL> (--password-file <file>|--token-file <file>|--verify-code-file <file>) [options]

Options:
  --host <ip>              Printer IP address (LAN)
  --serial <serial>        Printer serial number (required)
  --access-code-file <f>   File containing LAN access code (or BAMBU_ACCESS_CODE_FILE)
  --cloud                  Use Bambu Cloud MQTT instead of LAN
  --email <mail>           Bambu account e-mail (cloud)
  --password-file <f>      File containing Bambu account password (cloud)
  --token-file <f>         File containing Bambu cloud access token (cloud)
  --verify-code-file <f>   File containing 6-digit e-mail verification code (cloud)
  --mqtt-username <name>   Cloud MQTT username (u_...), if preference API is blocked
  --mqtt-username-file <f> File containing cloud MQTT username
  --region <global|china>  Cloud region, default: global
  --out <file>             Write JSONL dump to this file. Default: stdout only
  --duration <sec>         Stop after N seconds. Default: 30
  --no-pushall             Do not request pushall/get_version, only listen
  --help                   Show this help
`);
}

const cloud = hasFlag('cloud');
const host = getArg('host', 'BAMBU_HOST').trim();
const serial = getArg('serial', 'BAMBU_SERIAL').trim().toUpperCase();
const outFile = getArg('out', 'BAMBU_OUT').trim();
const durationSec = Number(getArg('duration', 'BAMBU_DURATION') || '30');
const region = getArg('region', 'BAMBU_REGION').trim() || 'global';
const email = getArg('email', 'BAMBU_EMAIL').trim();

const accessCode = readSecretFile(getArg('access-code-file', 'BAMBU_ACCESS_CODE_FILE'));
const password = readSecretFile(getArg('password-file', 'BAMBU_PASSWORD_FILE'));
const token = readSecretFile(getArg('token-file', 'BAMBU_TOKEN_FILE'));
const verifyCode = readSecretFile(getArg('verify-code-file', 'BAMBU_VERIFY_CODE_FILE'));
const mqttUsernameArg = (getArg('mqtt-username', 'BAMBU_CLOUD_MQTT_USERNAME') || readSecretFile(getArg('mqtt-username-file', 'BAMBU_CLOUD_MQTT_USERNAME_FILE'))).trim();

if (hasFlag('help') || !serial || (!cloud && (!host || !accessCode)) || (cloud && (!email || (!password && !token && !verifyCode)))) {
    usage();
    if (!hasFlag('help')) {
        console.error('Missing required arguments. For LAN: --host, --serial, --access-code-file. For cloud: --cloud, --email, --serial and one secret file (--password-file/--token-file/--verify-code-file).');
        process.exit(2);
    }
    process.exit(0);
}

async function resolveConnect() {
    if (!cloud) {
        return {
            url: `mqtts://${host}:8883`,
            options: {
                username: 'bblp',
                password: accessCode,
                rejectUnauthorized: false,
                minVersion: 'TLSv1.2',
                maxVersion: 'TLSv1.2',
                connectTimeout: 10000,
                reconnectPeriod: 0,
            },
            label: `LAN ${host}`,
        };
    }
    // Reuse adapter's cloud auth logic.
    const { buildMqttConnect } = require(path.resolve(__dirname, '../lib/bambu-cloud.js'));
    const config = {
        connectionMode: 'cloud',
        cloudRegion: region,
        cloudEmail: email,
        cloudLoginMethod: password ? 'password' : 'emailCode',
        cloudPassword: password,
        cloudAccessToken: token,
        cloudVerifyCode: verifyCode,
        cloudMqttUsername: mqttUsernameArg || '',
        cloudUserId: process.env.BAMBU_CLOUD_USER_ID || '',
    };
    const log = (level, msg) => console.error(`[cloud ${level}] ${msg}`);
    const connect = await buildMqttConnect(config, log);
    connect.options = { ...connect.options, connectTimeout: 15000, reconnectPeriod: 0 };
    return { ...connect, label: `Cloud ${region} (${connect.options.username})` };
}

(async () => {
    let connect;
    try {
        connect = await resolveConnect();
    } catch (err) {
        // Preference API can be blocked (403) even though login/token is valid.
        // Save token to a temp file for reuse and allow retry with --mqtt-username / --mqtt-username-file.
        if (err && err.code === 'preferenceFailed' && err.cloudAccessTokenFromLogin) {
            const tokenPath = '/tmp/opencode/bambu-cloud-access-token';
            try {
                fs.mkdirSync('/tmp/opencode', { recursive: true });
                fs.writeFileSync(tokenPath, String(err.cloudAccessTokenFromLogin), { mode: 0o600 });
                console.error(`Saved cloud access token to ${tokenPath} (local temp file, mode 0600) for reuse.`);
            } catch (_e) {
                // ignore
            }
            console.error('Preference API blocked; retry with --token-file /tmp/opencode/bambu-cloud-access-token --mqtt-username u_<id>');
        }
        console.error(`Could not resolve MQTT connection: ${err.message || err}`);
        if (err && err.code) console.error(`Code: ${err.code}`);
        process.exit(1);
    }

    const reportTopic = `device/${serial}/report`;
    const requestTopic = `device/${serial}/request`;

    let outStream = null;
    if (outFile) {
        const resolved = path.resolve(outFile);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        outStream = fs.createWriteStream(resolved, { flags: 'a' });
        console.error(`Writing JSONL dump to ${resolved}`);
    }

    console.error(`Connecting to ${connect.url.replace(/\/\/.*@/, '//')} (${connect.label}, serial ${serial}) ...`);
    console.error('Note: output may contain personal data; review before sharing.');

    const client = mqtt.connect(connect.url, connect.options);
    let messageCount = 0;
    let finished = false;

    function writeRecord(record) {
        const line = JSON.stringify(record);
        console.log(line);
        if (outStream) outStream.write(`${line}\n`);
    }
    function finish(reason, exitCode = 0) {
        if (finished) return;
        finished = true;
        console.error(`\n${reason}. Messages captured: ${messageCount}.`);
        client.end(true, () => {
            if (outStream) outStream.end(() => process.exit(exitCode));
            else process.exit(exitCode);
        });
        setTimeout(() => process.exit(exitCode), 2000).unref();
    }

    client.on('connect', () => {
        console.error(`Connected. Subscribing to ${reportTopic} ...`);
        client.subscribe([reportTopic], err => {
            if (err) return finish(`Subscribe failed: ${err.message || err}`, 1);
            console.error('Subscribed.');
            if (!hasFlag('no-pushall')) {
                const info = { info: { sequence_id: '0', command: 'get_version' } };
                const pushing = { pushing: { sequence_id: '0', command: 'pushall' } };
                client.publish(requestTopic, JSON.stringify(info), { qos: 0 }, () => {});
                client.publish(requestTopic, JSON.stringify(pushing), { qos: 0 }, err2 => {
                    if (err2) console.error(`pushall publish failed: ${err2.message || err2}`);
                    else console.error(`Requested get_version + pushall on ${requestTopic}. Waiting for reports ...`);
                });
            } else {
                console.error('Listening only (--no-pushall). Waiting for reports ...');
            }
        });
    });

    client.on('message', (topic, payload) => {
        messageCount += 1;
        const text = payload.toString('utf8');
        let parsed;
        try { parsed = JSON.parse(text); } catch (_e) { parsed = null; }
        writeRecord({ ts: new Date().toISOString(), topic, payload: parsed !== null ? parsed : text });
    });
    client.on('error', err => finish(`MQTT error: ${err.message || err}`, 1));
    client.on('close', () => { if (!finished) console.error('Connection closed.'); });

    const durationMs = Number.isFinite(durationSec) && durationSec > 0 ? durationSec * 1000 : 30000;
    setTimeout(() => finish(`Done (duration ${durationMs / 1000}s reached)`), durationMs).unref();
    process.on('SIGINT', () => finish('Interrupted (SIGINT)', 130));
    process.on('SIGTERM', () => finish('Interrupted (SIGTERM)', 143));
})();
