#!/usr/bin/env node
/* Turn a capture.mjs frame folder into a looping web video and its poster.

   node tools/capture/encode.mjs --frames /tmp/frames/print --out assets/video/print-16x10 \
     --size 1280x800 [--small 832x520] [--crossfade 1] [--crf 21] [--from 0] [--to N]

   --crossfade S  seamless loop for continuous motion: the last S seconds of the take dissolve into
                  its first S seconds, so the output is (take - S) long and loops without a cut.
                  Leave it at 0 when the take is exactly one cycle of the scene's own loop.
   Writes <out>.mp4 (H.264, BT.709 matrix and primaries with the sRGB transfer the frames really have —
   tagging it BT.709 makes Chrome play it brighter than the poster and the live scene — faststart), <out>.webp (the first frame of the video, for the
   poster attribute) and, with --small, <out>-s.mp4 for phones. */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i < 0 ? d : argv[i + 1]; };
const dir = resolve(arg('frames'));
const out = resolve(arg('out'));
const meta = existsSync(join(dir, 'meta.json')) ? JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) : {};
const fps = +arg('fps', meta.fps || 60);
const ext = meta.format || 'png';
const all = readdirSync(dir).filter((f) => f.endsWith('.' + ext)).sort();
const from = +arg('from', 0), to = +arg('to', all.length);
const N = to - from;
const [W, H] = arg('size', '1280x800').split('x').map(Number);
const small = arg('small', '');
const xf = Math.round(+arg('crossfade', 0) * fps);
const crf = arg('crf', '21');
const preset = arg('preset', 'slow');
if (!N || N < 2) { console.error('no frames in', dir); process.exit(2); }
if (xf * 2 >= N) { console.error('crossfade too long for', N, 'frames'); process.exit(2); }
mkdirSync(dirname(out), { recursive: true });

const run = (args) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) { console.error('ffmpeg failed'); process.exit(1); }
};
const input = ['-framerate', String(fps), '-start_number', String(from), '-i', join(dir, '%05d.' + ext)];
const scale = (w, h) => `scale=${w}:${h}:flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709:range=tv`;
const graph = (w, h) => xf > 0
  ? `[0:v]format=rgb24,split[a][b];[a]trim=start_frame=${xf}:end_frame=${N},setpts=PTS-STARTPTS[m];` +
    `[b]trim=start_frame=0:end_frame=${xf},setpts=PTS-STARTPTS[h];` +
    `[m][h]xfade=transition=fade:duration=${(xf / fps).toFixed(6)}:offset=${((N - 2 * xf) / fps).toFixed(6)},${scale(w, h)}[v]`
  : `[0:v]trim=end_frame=${N},setpts=PTS-STARTPTS,format=rgb24,${scale(w, h)}[v]`;
const x264 = (w, h, file) => run([...input, '-filter_complex', graph(w, h), '-map', '[v]', '-an',
  '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high', '-pix_fmt', 'yuv420p',
  '-g', String(fps * 6), '-bf', '3', '-movflags', '+faststart', '-x264-params', 'colorprim=bt709:transfer=iec61966-2-1:colormatrix=bt709',
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'iec61966-2-1', '-color_range', 'tv',
  '-r', String(fps), file]);

x264(W, H, out + '.mp4');
if (small) { const [w2, h2] = small.split('x').map(Number); x264(w2, h2, out + '-s.mp4'); }

// poster: the video's first frame, from the lossless source
const first = from + xf;
const tmp = join(tmpdir(), 'enc-poster-' + process.pid + '.png');
run(['-i', join(dir, String(first).padStart(5, '0') + '.' + ext), '-vf', `scale=${W}:${H}:flags=lanczos`, tmp]);
const cw = spawnSync('cwebp', ['-quiet', '-q', '84', '-m', '6', '-sharp_yuv', tmp, '-o', out + '.webp'], { stdio: 'inherit' });
rmSync(tmp, { force: true });
if (cw.status !== 0) { console.error('cwebp failed'); process.exit(1); }

const kb = (f) => (existsSync(f) ? (statSync(f).size / 1024).toFixed(0) + ' KB' : '-');
const secs = ((N - xf) / fps).toFixed(2);
console.log(`${out}.mp4  ${W}x${H}  ${secs} s @ ${fps} fps  ${kb(out + '.mp4')}` + (small ? `  · small ${kb(out + '-s.mp4')}` : '') + `  · poster ${kb(out + '.webp')}`);
