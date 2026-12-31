import { RunIntent } from '../../src/run-intent.ts'
import type { prepareIntent } from '../../src/run-plan.ts'

type Packet = NonNullable<ReturnType<typeof prepareIntent>>['input']

/** Substitute only the DSH transport. Use production grant checks, evidence resolution and turn completion. */
export function scriptedIntent(decide: (packet: Packet, instructions: string) => unknown, policy?: string) {
  return new RunIntent({
    async submit(request) {
      if (!('instructions' in request)) throw new Error('expected an activity proposal')
      if (!request.valid()) return request.finish('failed')
      request.handle(await decide(JSON.parse(JSON.stringify(request.packet())) as Packet, request.instructions))
      request.finish('done')
    },
  }, policy)
}
