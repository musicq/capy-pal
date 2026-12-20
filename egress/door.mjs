/**
 * A door from this host to the first computer, for an assistant run outside compose (pnpm start / pnpm chat).
 *
 * The computers' networks are internal, and Docker publishes no ports from an internal network. So this stands on the
 * first computer's network and on one that can publish, listens on 7410, and passes every connection to that
 * computer's runner as it came. It adds nothing and checks nothing: the runner still asks for its token.
 * Started only when asked for (`docker compose up -d door`).
 */
import { connect, createServer } from 'node:net';

const PORT = Number(process.env.PORT ?? 7410);
const [host, port] = (process.env.DOOR_TO ?? 'computer-1:7410').split(':');

createServer(from => {
  const to = connect(Number(port), host);
  const shut = () => {
    from.destroy();
    to.destroy();
  };
  for (const s of [from, to]) {
    s.on('error', shut);
    s.on('close', shut);
  }
  from.pipe(to);
  to.pipe(from);
}).listen(PORT, () => console.log(`door listening on ${PORT}, to ${host}:${port}`));
