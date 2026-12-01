import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const run = promisify(execFile);
const sessions = new Map();
const image = process.env.ANDROID_TV_IMAGE || "redroid/redroid:14.0.0-latest";
const network = process.env.ANDROID_DOCKER_NETWORK || "bridge";
const adbBin = process.env.ADB_BIN || "adb";
const dockerBin = process.env.DOCKER_BIN || "docker";
const startupTimeoutMs = Number(process.env.ANDROID_STARTUP_TIMEOUT_MS || 180000);
const memoryLimit = process.env.ANDROID_CONTAINER_MEMORY || "3g";
const cpuLimit = process.env.ANDROID_CONTAINER_CPUS || "2.0";

async function command(file, args, options = {}) {
  const { stdout = "", stderr = "" } = await run(file, args, {
    timeout: options.timeout || 30000,
    maxBuffer: 8 * 1024 * 1024,
    ...options
  });
  return stdout.trim() || stderr.trim();
}

async function adb(serial, ...args) {
  return command(adbBin, ["-s", serial, ...args], { timeout: 60000 });
}

async function waitForDevice(serial) {
  const deadline = Date.now() + startupTimeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const state = await command(adbBin, ["connect", serial], { timeout: 10000 });
      if (/connected|already connected/i.test(state)) {
        const boot = await adb(serial, "shell", "getprop", "sys.boot_completed");
        if (boot === "1") return;
      }
    } catch (error) {
      lastError = error.message;
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  throw new Error(`Android did not finish booting before timeout. ${lastError}`);
}

export async function createSession(ownerId) {
  const id = randomUUID();
  const name = `gtv-${id.slice(0, 12)}`;
  const volume = `gtv-data-${id}`;
  const args = [
    "run", "-d", "--name", name, "--label", "googletv-web.managed=true",
    "--label", `googletv-web.session=${id}`,
    "--network", network, "--privileged",
    "--memory", memoryLimit, "--cpus", cpuLimit,
    "--restart", "unless-stopped",
    "-v", `${volume}:/data`,
    "-p", "127.0.0.1::5555",
    image,
    "androidboot.redroid_width=1920",
    "androidboot.redroid_height=1080",
    "androidboot.redroid_dpi=240",
    "androidboot.redroid_fps=30"
  ];

  await command(dockerBin, ["volume", "create", volume]);
  try {
    await command(dockerBin, args, { timeout: 120000 });
    const portJson = await command(dockerBin, ["inspect", "--format", "{{json .NetworkSettings.Ports}}", name]);
    const ports = JSON.parse(portJson);
    const hostPort = ports["5555/tcp"]?.[0]?.HostPort;
    if (!hostPort) throw new Error("Docker did not publish the Android ADB port.");
    const serial = `127.0.0.1:${hostPort}`;
    await waitForDevice(serial);
    const session = {
      id, ownerId, name, volume, serial, status: "running",
      createdAt: new Date().toISOString(), image
    };
    sessions.set(id, session);
    return publicSession(session);
  } catch (error) {
    await command(dockerBin, ["rm", "-f", name]).catch(() => {});
    await command(dockerBin, ["volume", "rm", volume]).catch(() => {});
    throw error;
  }
}

function publicSession(session) {
  return {
    id: session.id,
    status: session.status,
    createdAt: session.createdAt,
    image: session.image
  };
}

export function getSession(id, ownerId) {
  const session = sessions.get(id);
  if (!session || session.ownerId !== ownerId) return null;
  return session;
}

export function listSessions(ownerId) {
  return [...sessions.values()]
    .filter(session => session.ownerId === ownerId)
    .map(publicSession);
}

export async function stopSession(id, ownerId) {
  const session = getSession(id, ownerId);
  if (!session) return false;
  if (session.status !== "stopped") {
    await command(adbBin, ["disconnect", session.serial]).catch(() => {});
    await command(dockerBin, ["stop", session.name]);
    session.status = "stopped";
  }
  // Keep both the container and named /data volume so this session can resume.
  return true;
}

export async function startSession(id, ownerId) {
  const session = getSession(id, ownerId);
  if (!session) throw new Error("Session not found.");
  if (session.status === "running") return publicSession(session);
  await command(dockerBin, ["start", session.name], { timeout: 60000 });
  await waitForDevice(session.serial);
  session.status = "running";
  return publicSession(session);
}

export async function deleteSession(id, ownerId) {
  const session = getSession(id, ownerId);
  if (!session) return false;
  await command(adbBin, ["disconnect", session.serial]).catch(() => {});
  await command(dockerBin, ["rm", "-f", session.name]).catch(() => {});
  await command(dockerBin, ["volume", "rm", session.volume]);
  sessions.delete(id);
  return true;
}

export async function sendKey(id, ownerId, keyCode) {
  const session = getSession(id, ownerId);
  if (!session) throw new Error("Session not found.");
  const allowed = new Set([3, 4, 19, 20, 21, 22, 23, 24, 25, 26, 82]);
  if (!allowed.has(keyCode)) throw new Error("Unsupported Android key code.");
  return adb(session.serial, "shell", "input", "keyevent", String(keyCode));
}


export async function installApk(id, ownerId, apkPath) {
  const session = getSession(id, ownerId);
  if (!session) throw new Error("Session not found.");
  return adb(session.serial, "install", "-r", "-g", apkPath);
}

export async function screenshot(id, ownerId) {
  const session = getSession(id, ownerId);
  if (!session) throw new Error("Session not found.");
  const { stdout } = await run(adbBin, ["-s", session.serial, "exec-out", "screencap", "-p"], {
    encoding: "buffer", timeout: 20000, maxBuffer: 16 * 1024 * 1024
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, "binary");
}

export async function backendHealth() {
  const docker = await command(dockerBin, ["version", "--format", "{{.Server.Version}}"], { timeout: 10000 });
  const adbVersion = await command(adbBin, ["version"], { timeout: 10000 });
  return { ok: true, docker, adb: adbVersion.split("\n")[0], androidImage: image };
}
