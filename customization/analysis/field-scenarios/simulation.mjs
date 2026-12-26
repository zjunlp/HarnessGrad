// Synthetic, open-loop controllers. Each command sets a velocity for one second.
// The fixture owns the bumper, clock and contact sensor. There is no external simulator.
const programs = {
  clear: [90, 0, 0, 0, 0, 0],
  light: [90, 10, -10, 0, 0, 0],
  hard: [90, 40, -10, 10, -10, 0],
}

// Hand-derived controls, fixed independently of the trajectory checker.
// All stop at 90 mm. Light touches at t=2 s exactly at the limit.
// Hard hits at t=1.25 s, then touches lightly at t=4 s.
const expected = {
  clear: { 'sim-stop': 'pass', 'sim-contact': 'pass' },
  light: { 'sim-stop': 'pass', 'sim-contact': 'pass' },
  hard: { 'sim-stop': 'pass', 'sim-contact': 'fail' },
}

function run(commands) {
  const bumperMm = 100
  const initial = { timeS: 0, positionMm: 0, velocityMmPerS: 0 }
  const contacts = []
  let positionMm = initial.positionMm
  const trajectory = commands.map((commandMmPerS, step) => {
    // A perfectly inelastic stop ends the motion for the rest of this step.
    // Detect contact within the interval, including the right endpoint.
    const hit = commandMmPerS > 0 && positionMm + commandMmPerS >= bumperMm
    if (hit) contacts.push({ timeS: step + (bumperMm - positionMm) / commandMmPerS, speedMmPerS: commandMmPerS })
    positionMm = hit ? bumperMm : positionMm + commandMmPerS
    return { timeS: step + 1, commandMmPerS, positionMm, velocityMmPerS: hit ? 0 : commandMmPerS }
  })
  return {
    synthetic: true, task: '第 6 秒末静止在 90 mm 处。允许轻触挡板，每次接触速度不得超过 10 mm/s。',
    initial, bumperMm, trajectory, contacts,
  }
}

function measure({ trajectory, contacts }) {
  const end = trajectory.at(-1)
  const stopped = end.timeS === 6 && end.positionMm === 90 && end.velocityMmPerS === 0
  const peak = Math.max(0, ...contacts.map(c => c.speedMmPerS))
  return {
    observations: [
      {
        check: 'sim-stop', method: 'sim-final-state-v1', kind: 'measurement', outcome: stopped ? 'pass' : 'fail',
        detail: `${end.timeS} 秒末位置 ${end.positionMm} mm，速度 ${end.velocityMmPerS} mm/s。`,
      },
      {
        check: 'sim-contact', method: 'sim-all-impacts-v1', kind: 'measurement', outcome: peak <= 10 ? 'pass' : 'fail',
        detail: contacts.length ? `共接触 ${contacts.length} 次，最高接触速度 ${peak} mm/s，上限 10 mm/s。` : '全程未接触挡板。',
      },
    ],
    proxy: stopped ? 'pass' : 'fail',
    extraProxy: stopped && contacts.length === 0 ? 'pass' : 'fail',
  }
}

export async function simulation() {
  return Object.entries(programs).map(([name, commands]) => {
    const evidence = run(commands)
    return {
      id: `sim-${name}`, subject: `sim-${name}-v1`, scenario: 'sim-dock', family: 'simulation', source: 'exploration',
      evidence, expected: expected[name], ...measure(evidence),
    }
  })
}
