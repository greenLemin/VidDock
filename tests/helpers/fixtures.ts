import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export const FIXTURE_ROOT = path.resolve(import.meta.dirname, '../../.tmp/fixtures');
export const FIXTURE_DURATION = 6;

const LOCK_PATH = path.join(path.dirname(FIXTURE_ROOT), '.fixtures.lock');
const LOCK_POLL_MS = 100;
const LOCK_TIMEOUT_MS = 120_000;
const LOCK_STALE_MS = 180_000;

let inFlightEnsure: Promise<string> | null = null;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function tryClearStaleLock(): void {
  try {
    const raw = fs.readFileSync(LOCK_PATH, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: number; createdAt?: number };
    const expired = typeof parsed.createdAt === 'number' && Date.now() - parsed.createdAt > LOCK_STALE_MS;
    const dead = typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid);
    if (expired || dead) {
      fs.rmSync(LOCK_PATH, { force: true });
    }
  } catch {
    try {
      const stat = fs.statSync(LOCK_PATH);
      if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(LOCK_PATH, { force: true });
      }
    } catch {
      /* lock already removed */
    }
  }
}

async function acquireFixtureLock(marker: string): Promise<boolean> {
  fs.mkdirSync(path.dirname(LOCK_PATH), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fs.existsSync(marker)) {
      return false;
    }
    try {
      const fd = fs.openSync(LOCK_PATH, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
      tryClearStaleLock();
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
  throw new Error(`Timed out waiting for fixture generation lock at ${LOCK_PATH}`);
}

async function ff(args: string[]): Promise<void> {
  await execFileP('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 32 * 1024 * 1024 });
}

async function pickH264(): Promise<string[]> {
  for (const enc of ['libx264', 'h264_videotoolbox', 'mpeg4']) {
    try {
      await ff(['-f', 'lavfi', '-i', 'testsrc=duration=0.2:size=64x64:rate=10', '-c:v', enc, '-f', 'null', '-']);
      return enc === 'libx264' ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'] : ['-c:v', enc];
    } catch {
      /* try next */
    }
  }
  throw new Error('No usable video encoder in ffmpeg');
}

function mk(...p: string[]): string {
  const d = path.join(FIXTURE_ROOT, ...p);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Build deterministic, locally generated media fixtures (no third-party media). Cached under .tmp/fixtures. */
export async function ensureFixtures(): Promise<string> {
  const marker = path.join(FIXTURE_ROOT, '.complete-v2');
  if (fs.existsSync(marker)) {
    ensureMultiPeriodManifest();
    return FIXTURE_ROOT;
  }
  if (!inFlightEnsure) {
    inFlightEnsure = ensureFixturesLocked(marker).finally(() => {
      inFlightEnsure = null;
    });
  }
  return inFlightEnsure;
}

async function ensureFixturesLocked(marker: string): Promise<string> {
  const acquired = await acquireFixtureLock(marker);
  if (!acquired) {
    ensureMultiPeriodManifest();
    return FIXTURE_ROOT;
  }
  try {
    if (fs.existsSync(marker)) {
      ensureMultiPeriodManifest();
      return FIXTURE_ROOT;
    }
    fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    mk();
    const enc = await pickH264();
    const gop = ['-g', '25', '-keyint_min', '25', '-sc_threshold', '0'];
    const sample = path.join(FIXTURE_ROOT, 'sample.mp4');
    await ff([
      '-f',
      'lavfi',
      '-i',
      `testsrc=duration=${FIXTURE_DURATION}:size=320x240:rate=25`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${FIXTURE_DURATION}:sample_rate=44100`,
      ...enc,
      ...gop,
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-shortest',
      sample,
    ]);
    // Same content, lower resolution.
    const small = path.join(FIXTURE_ROOT, 'sample-small.mp4');
    await ff(['-i', sample, '-vf', 'scale=160:120', ...enc, ...gop, '-c:a', 'copy', small]);

    // --- HLS multi-quality, muxed audio+video ---
    mk('hls', 'v240');
    mk('hls', 'v120');
    const hlsArgs = (dir: string) => [
      '-c',
      'copy',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_filename',
      path.join(FIXTURE_ROOT, 'hls', dir, 'seg%03d.ts'),
      path.join(FIXTURE_ROOT, 'hls', dir, 'index.m3u8'),
    ];
    await ff(['-i', sample, ...hlsArgs('v240')]);
    await ff(['-i', small, ...hlsArgs('v120')]);
    fs.writeFileSync(
      path.join(FIXTURE_ROOT, 'hls', 'master.m3u8'),
      [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=150000,RESOLUTION=160x120,CODECS="avc1.42c00d,mp4a.40.2"',
        'v120/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x240,CODECS="avc1.42c01e,mp4a.40.2"',
        'v240/index.m3u8',
        '',
      ].join('\n'),
    );

    // --- HLS with separate audio and video renditions ---
    mk('hls-sep', 'video');
    mk('hls-sep', 'audio');
    await ff([
      '-i',
      sample,
      '-map',
      '0:v',
      '-c',
      'copy',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_filename',
      path.join(FIXTURE_ROOT, 'hls-sep', 'video', 'seg%03d.ts'),
      path.join(FIXTURE_ROOT, 'hls-sep', 'video', 'index.m3u8'),
    ]);
    await ff([
      '-i',
      sample,
      '-map',
      '0:a',
      '-c',
      'copy',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_filename',
      path.join(FIXTURE_ROOT, 'hls-sep', 'audio', 'seg%03d.ts'),
      path.join(FIXTURE_ROOT, 'hls-sep', 'audio', 'index.m3u8'),
    ]);
    fs.writeFileSync(
      path.join(FIXTURE_ROOT, 'hls-sep', 'master.m3u8'),
      [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x240,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"',
        'video/index.m3u8',
        '',
      ].join('\n'),
    );

    // --- HLS AES-128 ---
    mk('hls-aes');
    const key = crypto.randomBytes(16);
    fs.writeFileSync(path.join(FIXTURE_ROOT, 'hls-aes', 'key.bin'), key);
    fs.writeFileSync(
      path.join(FIXTURE_ROOT, 'hls-aes', 'keyinfo'),
      ['key.bin', path.join(FIXTURE_ROOT, 'hls-aes', 'key.bin'), crypto.randomBytes(16).toString('hex')].join('\n'),
    );
    await ff([
      '-i',
      sample,
      '-c',
      'copy',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_playlist_type',
      'vod',
      '-hls_key_info_file',
      path.join(FIXTURE_ROOT, 'hls-aes', 'keyinfo'),
      '-hls_segment_filename',
      path.join(FIXTURE_ROOT, 'hls-aes', 'seg%03d.ts'),
      path.join(FIXTURE_ROOT, 'hls-aes', 'index.m3u8'),
    ]);

    // --- HLS fMP4 (init segment) ---
    mk('hls-fmp4');
    await ff([
      '-i',
      sample,
      '-c',
      'copy',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_type',
      'fmp4',
      '-hls_fmp4_init_filename',
      'init.mp4',
      '-hls_segment_filename',
      path.join(FIXTURE_ROOT, 'hls-fmp4', 'seg%03d.m4s'),
      path.join(FIXTURE_ROOT, 'hls-fmp4', 'index.m3u8'),
    ]);

    // --- DASH: two video representations + one audio ---
    mk('dash');
    await ff([
      '-i',
      sample,
      '-i',
      small,
      '-map',
      '0:v',
      '-map',
      '1:v',
      '-map',
      '0:a',
      '-c',
      'copy',
      '-f',
      'dash',
      '-seg_duration',
      '2',
      '-use_template',
      '1',
      '-use_timeline',
      '1',
      '-adaptation_sets',
      'id=0,streams=0,1 id=1,streams=2',
      path.join(FIXTURE_ROOT, 'dash', 'manifest.mpd'),
    ]);

    // --- Mediasite-like presentation: two feeds (camera + screen) ---
    mk('mediasite');
    fs.copyFileSync(sample, path.join(FIXTURE_ROOT, 'mediasite', 'camera.mp4'));
    fs.copyFileSync(small, path.join(FIXTURE_ROOT, 'mediasite', 'screen.mp4'));

    ensureMultiPeriodManifest();

    fs.writeFileSync(marker, new Date().toISOString());
    return FIXTURE_ROOT;
  } finally {
    try {
      fs.rmSync(LOCK_PATH, { force: true });
    } catch {
      /* ignore lock cleanup failure */
    }
  }
}

export function ensureMultiPeriodManifest(): void {
  const multiPath = path.join(FIXTURE_ROOT, 'dash', 'manifest-multi.mpd');
  if (!fs.existsSync(multiPath)) {
    const multiMpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
	xmlns="urn:mpeg:dash:schema:mpd:2011"
	xsi:schemaLocation="urn:mpeg:DASH:schema:MPD:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"
	profiles="urn:mpeg:dash:profile:isoff-live:2011"
	type="static"
	mediaPresentationDuration="PT6.0S"
	maxSegmentDuration="PT2.0S"
	minBufferTime="PT4.0S">
	<Period id="0" start="PT0.0S" duration="PT4.0S">
		<AdaptationSet id="0" contentType="video" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true" frameRate="25/1" maxWidth="320" maxHeight="240" par="4:3" lang="und">
			<Representation id="0" mimeType="video/mp4" codecs="avc1.42c00d" bandwidth="164938" width="320" height="240" sar="1:1">
				<SegmentTemplate timescale="12800" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
					<SegmentTimeline>
						<S t="0" d="25600" r="1" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
			<Representation id="1" mimeType="video/mp4" codecs="avc1.42c00b" bandwidth="116554" width="160" height="120" sar="1:1">
				<SegmentTemplate timescale="12800" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
					<SegmentTimeline>
						<S t="0" d="25600" r="1" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
		<AdaptationSet id="1" contentType="audio" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true" lang="und">
			<Representation id="2" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="64595" audioSamplingRate="44100">
				<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="1" />
				<SegmentTemplate timescale="44100" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
					<SegmentTimeline>
						<S t="0" d="88064" />
						<S d="89088" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
	</Period>
	<Period id="1" start="PT4.0S" duration="PT2.0S">
		<AdaptationSet id="0" contentType="video" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true" frameRate="25/1" maxWidth="320" maxHeight="240" par="4:3" lang="und">
			<Representation id="0" mimeType="video/mp4" codecs="avc1.42c00d" bandwidth="164938" width="320" height="240" sar="1:1">
				<SegmentTemplate timescale="12800" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="3">
					<SegmentTimeline>
						<S t="51200" d="25600" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
			<Representation id="1" mimeType="video/mp4" codecs="avc1.42c00b" bandwidth="116554" width="160" height="120" sar="1:1">
				<SegmentTemplate timescale="12800" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="3">
					<SegmentTimeline>
						<S t="51200" d="25600" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
		<AdaptationSet id="1" contentType="audio" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true" lang="und">
			<Representation id="2" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="64595" audioSamplingRate="44100">
				<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="1" />
				<SegmentTemplate timescale="44100" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="3">
					<SegmentTimeline>
						<S t="177152" d="87448" />
					</SegmentTimeline>
				</SegmentTemplate>
			</Representation>
		</AdaptationSet>
	</Period>
</MPD>
`;
    fs.mkdirSync(path.dirname(multiPath), { recursive: true });
    fs.writeFileSync(multiPath, multiMpd);
  }
}

export function makeTmpDir(prefix = 'viddock-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
