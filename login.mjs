import { plugin, store, channelKey } from './provider.mjs'
process.umask(0o077)
async function main() {
  if (!process.stdout.isTTY) throw Error('Interactive terminal required')
  if (process.argv[2] === 'key') {
    console.log(channelKey(true))
    return
  }
  const { hooks } = await plugin()
  const method = hooks.auth.methods[0]
  if (method.type !== 'oauth' || method.prompts?.length) throw Error('Unexpected login method')
  const flow = await method.authorize()
  if (flow.method !== 'auto' || new URL(flow.url).protocol !== 'https:')
    throw Error('Unexpected login flow')
  console.log('Open this private WorkBuddy authorization page in your browser:\n' + flow.url)
  const result = await flow.callback()
  if (result?.type !== 'success' || !result.access) throw Error('Authorization incomplete')
  store({ ...result, type: 'oauth' })
  channelKey(true)
  console.log('Signed in. Run node login.mjs key in a private terminal to view the channel key.')
}
main()
  .then(() => process.exit(0))
  .catch(() => {
    console.error(
      'Login or key setup failed. Use an interactive terminal and check the state directory.',
    )
    process.exit(1)
  })
