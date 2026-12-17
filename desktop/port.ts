// The desktop app's port. The page keeps the theme, the mics and the projector's size and lines in its localStorage,
// which belongs to its origin, http://127.0.0.1:<port>: a new port at every launch would start the page empty each
// time. So the app serves its page on one fixed port, and takes any free one only when that one is taken.
// No Electron here, so the unit tests can run it (UNIT-PORT-01).
import net from 'node:net';

/** The desktop app's page is served here: an uncommon port, so rarely taken. Changing it forgets what the page kept. */
export const APP_PORT = 41721;

/** Resolves with the port once it could be listened on at host (0: any free port, then the one given), else rejects. */
export function tryPort(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject); // EADDRINUSE: another program, or another copy of the app (npm run app beside it)
    probe.listen(port, host, () => {
      const { port: got } = probe.address() as net.AddressInfo; // listening on a TCP port
      probe.close(() => resolve(got));
    });
  });
}

/**
 * The port to serve the page on: `preferred` when free (fixed: true). When it is taken, any free port: the app works,
 * but its page starts with nothing kept for that launch (fixed: false). Automated checks (`test`) always take a free
 * port, as several may run side by side.
 */
export async function appPort(host: string, { test = false, preferred = APP_PORT } = {}): Promise<{ port: number; fixed: boolean }> {
  if (!test) {
    try {
      return { port: await tryPort(preferred, host), fixed: true };
    } catch {
      // taken: fall through
    }
  }
  return { port: await tryPort(0, host), fixed: false };
}
