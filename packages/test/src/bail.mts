import * as reporters from 'node:test/reporters';
import { Readable } from 'node:stream';

/** A reporter that ends its output at the first failure, calls `stop` and waits for the run to end. */
export function bailReporter(name: string | undefined, stop: () => void) {
  return async function* bail(source: AsyncIterable<reporters.TestEvent>): AsyncGenerator<string> {
    // Iterated by hand, because leaving a `for await` loop would destroy the source before its processes end.
    const events = source[Symbol.asyncIterator]();
    let failed = false;
    async function* untilFailure(): AsyncGenerator<reporters.TestEvent> {
      while (!failed) {
        const { done, value: event } = await events.next();
        if (done) return;
        yield event;
        failed = event.type === 'test:fail' && !event.data.todo;
      }
    }
    if (name !== 'spec' && name !== 'tap' && name !== 'dot' && name !== 'junit') throw Error('Invalid reporter');
    const reporter = name === 'spec' ? new reporters[name]() : reporters[name];
    // Node may buffer yielded chunks downstream even after the reporter finishes.
    for await (const chunk of Readable.from(untilFailure()).compose(reporter)) {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(chunk, error => error ? reject(error) : resolve());
      });
    }
    if (!failed) return;
    stop();
    while (!(await events.next()).done);
  };
}

/** For `node --test`, whose own SIGTERM listener ends the test files and exits with 1. */
export default bailReporter(process.env.PULSEC_TEST_REPORTER, () => {
  if (!process.emit('SIGTERM')) process.exit(1);
});
