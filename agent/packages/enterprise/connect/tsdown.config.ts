import { clientBundle } from '../../client/tsdown.client.ts'

// The host half carries standard decorators (@Remote on TypertRemoteService
// methods); target es2024 lets oxc pass them through raw, which Node cannot
// parse. es2022 forces the decorator transform — Node 20+ runs it fine.
export default clientBundle(import.meta.dirname, ['lib/types/index.js'], {
  lib: { target: 'es2022' },
})
