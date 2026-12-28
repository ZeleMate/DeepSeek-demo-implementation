// Test only: answers every approval request with one grant, as a person at the prompt would. No
// bundle loads it. The contract test adds it by path to see an approved call through the real dsh.
export const name = 'approve-once'

/** @param {{ on(event: string, listener: (...args: any[]) => any): () => void }} ctx */
export function apply(ctx) {
  ctx.on('approval/request', async () => 'allowed-once')
}
