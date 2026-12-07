import type { EngineInterface } from 'claude-code'

import type { Runner } from '../core/workspace/runner.ts'
import { stepOf } from '../core/workspace/steps.ts'
import type { OpenStep } from '../core/workspace/steps.ts'

/** The Runner port over the engine's process call: git and gh run where the session runs. */
export function engineRunner($: EngineInterface): Runner {
  return {
    async run(argv, opts = {}) {
      const { exitCode, stdout, stderr, isStdoutTruncated } = await $.process.run(argv, {
        cwd: opts.cwd,
        stdin: opts.stdin,
        timeoutMs: opts.timeoutMs,
      })

      return { exitCode, stdout, stderr, isStdoutTruncated }
    },
  }
}

/** The same Runner, which also names in the status line the step each
 * command starts while a target opens: `diff-explorer: checking out PR #412`.
 * A command that is no step of its own (core/workspace/steps.ts) leaves the
 * line as it is, and a step is shown once however many commands it takes. */
export function reportingRunner($: EngineInterface, label: string): Runner {
  const runner = engineRunner($)
  let shown: OpenStep | null = null

  return {
    run(argv, opts) {
      const step = stepOf(argv)
      if (step !== null && step !== shown) {
        shown = step
        $.ui.status(`diff-explorer: ${step} ${label}`)
      }

      return runner.run(argv, opts)
    },
  }
}
