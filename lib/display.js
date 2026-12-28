const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const isLinux = os.platform() === 'linux';
const isDevMode = process.env.ORBIT_DEV === '1';
const WLR_RANDR = '/usr/bin/wlr-randr';
const CHECK_INTERVAL_MS = 5000;

// labwc always drives a screen at its preferred mode, and chromium's
// --window-size does not change that: a 4K TV makes the kiosk draw four times
// as many pixels as Full HD, which a Raspberry Pi 5 can't keep up with. So the
// panel's "Display Resolution" is enforced here as a ceiling on the output
// mode. We poll instead of setting it once at start because venue screens are
// plugged in and swapped while the kiosk is running.
//
// Screens slightly above the limit keep their native mode: a 1920x1200
// projector would only get blurry from being forced to 1920x1080.
const TOLERANCE = 1.25;

// Returns the mode to switch to, or null when the output is fine as it is.
function chooseMode(output, limit) {
  const modes = output.modes || [];
  const current = modes.find((m) => m.current);
  if (!output.enabled || !current) return null;
  if (current.width * current.height <= limit.width * limit.height * TOLERANCE) return null;
  const fits = modes.filter((m) => m.width <= limit.width && m.height <= limit.height);
  // Largest picture first, then the refresh rate closest to 60 Hz.
  fits.sort((a, b) =>
    b.width * b.height - a.width * a.height ||
    Math.abs(a.refresh - 60) - Math.abs(b.refresh - 60));
  return fits[0] || null;
}

// The compositor runs in the kiosk user's session while this server is a root
// service. As in audio.js, root can use the user's socket once
// XDG_RUNTIME_DIR points at the right /run/user/<uid>.
function findWaylandSockets() {
  const found = [];
  try {
    for (const uid of fs.readdirSync('/run/user')) {
      const dir = path.join('/run/user', uid);
      for (const name of fs.readdirSync(dir)) {
        if (/^wayland-\d+$/.test(name)) found.push({ dir, name });
      }
    }
  } catch {}
  return found;
}

function runRandr(socket, args) {
  return new Promise((resolve, reject) => {
    execFile(WLR_RANDR, args, {
      timeout: 5000,
      env: { ...process.env, XDG_RUNTIME_DIR: socket.dir, WAYLAND_DISPLAY: socket.name },
    }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

async function enforce(limit) {
  for (const socket of findWaylandSockets()) {
    let outputs;
    try {
      outputs = JSON.parse(await runRandr(socket, ['--json']));
    } catch {
      continue; // stale socket, or the compositor is restarting
    }
    for (const output of outputs) {
      const mode = chooseMode(output, limit);
      if (!mode) continue;
      const spec = `${mode.width}x${mode.height}@${mode.refresh.toFixed(6)}`;
      try {
        await runRandr(socket, ['--output', output.name, '--mode', spec]);
        console.log(`[display] ${output.name} was above ${limit.width}x${limit.height}, switched to ${spec}`);
      } catch (err) {
        console.warn(`[display] could not switch ${output.name} to ${spec}:`, err.message);
      }
    }
  }
}

// getLimit is called on every check, so a new setting applies without a restart.
function start(getLimit) {
  if (!isLinux || isDevMode) {
    console.log('[display] skipping (non-Linux or dev mode)');
    return;
  }
  let warned = false;
  const check = async () => {
    // Checked every time: the panel's update can install it while we run.
    if (fs.existsSync(WLR_RANDR)) {
      await enforce(getLimit()).catch((err) => console.warn('[display] check failed:', err.message));
    } else if (!warned) {
      warned = true;
      console.warn('[display] wlr-randr is not installed, the output resolution is not limited');
    }
    setTimeout(check, CHECK_INTERVAL_MS);
  };
  check();
}

module.exports = { start, chooseMode };
