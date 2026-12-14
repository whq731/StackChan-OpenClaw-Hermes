"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.readLocalTtsOutputConfig = readLocalTtsOutputConfig;
exports.resolveLocalTtsOutputTarget = resolveLocalTtsOutputTarget;
exports.playWavOnLocalTarget = playWavOnLocalTarget;
/**
 * Local TTS audio output — macOS implementation.
 *
 * Plays TTS wav buffers to the Mac's CURRENT default output device (the one
 * selected in System Settings → Sound → Output).  This lets the user pick the
 * destination purely from macOS UI: built-in speakers, a Bluetooth/USB speaker,
 * AirPlay, etc. — no device ID plumbing needed on our side.
 *
 * afplay cannot read from stdin, so each wav buffer is written to a temp file,
 * played, then removed.
 */
const child_process_1 = require("child_process");
const fs_1 = require("fs");
const os = __importStar(require("os"));
const path = __importStar(require("path"));
function readLocalTtsOutputConfig(env = process.env) {
    const volume = Number(env['STACKCHAN_LOCAL_TTS_OUTPUT_VOLUME'] ?? '0.35');
    const fallbackM5Volume = Number(env['STACKCHAN_LOCAL_TTS_FALLBACK_M5_VOLUME'] ?? '62');
    return {
        enabled: /^(1|true|yes|on)$/i.test(env['STACKCHAN_LOCAL_TTS_OUTPUT_ENABLED']?.trim() ?? ''),
        targetName: env['STACKCHAN_LOCAL_TTS_OUTPUT_TARGET_NAME']?.trim() || 'Mac default output',
        volume: Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0.35,
        fallbackM5Volume: Number.isFinite(fallbackM5Volume)
            ? Math.max(0, Math.min(100, Math.round(fallbackM5Volume)))
            : 62,
    };
}
/**
 * Run a command, capturing stdout/stderr and the real exit code/signal.
 *
 * NO artificial timeout: afplay blocks until the (possibly several-second-long)
 * wav finishes. A timeout here would SIGKILL afplay mid-utterance and look like
 * a "playback failed", which the caller treats as "fall back to the device
 * speaker" — exactly the "前半段出声后半段切回设备" symptom we saw.
 */
function runCommand(command, args) {
    return new Promise((resolve, reject) => {
        const child = (0, child_process_1.spawn)(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const stdout = [];
        const stderr = [];
        child.stdout.on('data', (chunk) => stdout.push(chunk));
        child.stderr.on('data', (chunk) => stderr.push(chunk));
        child.on('error', (error) => reject(error));
        child.on('close', (code, signal) => {
            if (code === 0) {
                resolve();
                return;
            }
            const detail = Buffer.concat(stderr).toString('utf8').trim()
                || Buffer.concat(stdout).toString('utf8').trim()
                || `code=${code} signal=${signal}`;
            reject(new Error(`${command} ${args.join(' ')} exited ${detail}`));
        });
    });
}
/** Placeholder target token; afplay always plays to the Mac system default output. */
const MAC_DEFAULT_OUTPUT = 'mac-default';
async function resolveLocalTtsOutputTarget(config) {
    if (!config.enabled)
        return null;
    try {
        // afplay ships with macOS at a fixed path; verify presence without relying
        // on afplay's own (non-zero) exit code for --help.
        await fs_1.promises.access('/usr/bin/afplay');
    }
    catch {
        return null;
    }
    return MAC_DEFAULT_OUTPUT;
}
async function playWavOnLocalTarget(_target, wav) {
    const tmpDir = os.tmpdir();
    const tmpFile = path.join(tmpDir, `stackchan-local-tts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
    try {
        await fs_1.promises.writeFile(tmpFile, wav);
        // afplay -v takes 0..1; clamp for safety.
        const volume = readLocalTtsOutputConfig().volume;
        const vol = Math.max(0, Math.min(1, volume));
        await runCommand('afplay', ['-v', vol.toFixed(3), tmpFile]);
    }
    finally {
        await fs_1.promises.rm(tmpFile, { force: true }).catch(() => { });
    }
}
