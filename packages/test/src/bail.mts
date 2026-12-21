import * as reporters from 'node:test/reporters';
import { Readable } from 'node:stream';

export default async function* bail(source: AsyncIterable<reporters.TestEvent>): AsyncGenerator<string> {
  let failed = false;
  async function* untilFailure(): AsyncGenerator<reporters.TestEvent> {
    for await (const event of source) {
      yield event;
      if (event.type === 'test:fail' && !event.data.todo) {
        failed = true;
        return;
      }
    }
  }
  const name = process.env.PULSEC_TEST_REPORTER;
  if (name !== 'spec' && name !== 'tap' && name !== 'dot' && name !== 'junit') throw Error('Invalid reporter');
  const reporter = name === 'spec' ? new reporters[name]() : reporters[name];
  // Node may buffer yielded chunks downstream even after the reporter finishes.
  for await (const chunk of Readable.from(untilFailure()).compose(reporter)) {
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(chunk, error => error ? reject(error) : resolve());
    });
  }
  if (failed) process.stdout.write('', () => process.exit(1));
}
