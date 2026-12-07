import antfu from '@antfu/eslint-config'

export default antfu({
  rules: {
    'antfu/if-newline': 'off',
    'ts/no-redeclare': 'off',
    'ts/no-namespace': 'off',
  },
})
