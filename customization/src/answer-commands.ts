// Shared by the answer sandboxes, installation checks and author guidance.
// Keep this module usable by the Console without consulting the host PATH.
export const answerSystemCommands = Object.freeze([
  'bash', 'sh', 'ls', 'cat', 'sed', 'grep', 'wc', 'head', 'tail', 'env', 'mkdir', 'python3',
])
export const answerCommands = Object.freeze([...answerSystemCommands, 'node'])

// prlimit starts the managed CLI. It is not a supported plugin dependency.
// Use the running Node executable, which need not be installed in /usr/bin.
export function answerCommandMounts(node: string) {
  return [
    ...['prlimit', ...answerSystemCommands].flatMap(name => ['--ro-bind', '/usr/bin/' + name, '/bin/' + name]),
    '--ro-bind', node, '/bin/node',
  ]
}
