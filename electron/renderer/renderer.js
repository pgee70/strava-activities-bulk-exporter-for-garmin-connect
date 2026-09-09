/* global api */
const logEl = document.getElementById('log')
const statusEl = document.getElementById('status')
const overlay = document.getElementById('modal-overlay')
const modalQuestion = document.getElementById('modal-question')
const modalInput = document.getElementById('modal-input')
const modalSubmit = document.getElementById('modal-submit')
const settingsPanel = document.getElementById('settings-panel')
const stepButtons = Array.from(document.querySelectorAll('#steps button'))

const icons = { info: 'ℹ', fetch: '🌐', success: '✔', warn: '⚠', error: '✖' }

function appendLog(level, message) {
  const line = document.createElement('div')
  line.className = level
  line.textContent = `${icons[level] || ''} ${message}`
  logEl.appendChild(line)
  logEl.scrollTop = logEl.scrollHeight
}

const cancelButton = document.getElementById('cancel')

function setBusy(busy) {
  stepButtons.forEach(b => (b.disabled = busy))
  cancelButton.disabled = !busy
  statusEl.textContent = busy
    ? 'Working… press Cancel to stop after the current step.'
    : 'Ready.'
}

cancelButton.addEventListener('click', () => {
  cancelButton.disabled = true
  overlay.classList.remove('visible') // dismiss any MFA/credential prompt
  confirmOverlay.classList.remove('visible') // dismiss any confirmation
  api.cancelCommand()
})

stepButtons.forEach(button => {
  button.addEventListener('click', async () => {
    appendLog('info', `▶ ${button.textContent.trim()}`)
    const result = await api.runCommand(button.dataset.command)
    if (!result.ok) appendLog('error', result.error || 'Command failed.')
  })
})

api.onLog(({ level, message }) => appendLog(level, message))
api.onBusy(setBusy)

api.onPrompt(question => {
  modalQuestion.textContent = question
  modalInput.value = ''
  overlay.classList.add('visible')
  modalInput.focus()
})

const confirmOverlay = document.getElementById('confirm-overlay')
const confirmQuestion = document.getElementById('confirm-question')

api.onConfirm(question => {
  confirmQuestion.textContent = question
  confirmOverlay.classList.add('visible')
})

function submitConfirm(value) {
  confirmOverlay.classList.remove('visible')
  api.submitConfirm(value)
}
document.getElementById('confirm-yes').addEventListener('click', () => submitConfirm(true))
document.getElementById('confirm-no').addEventListener('click', () => submitConfirm(false))

function submitPrompt() {
  overlay.classList.remove('visible')
  api.submitPrompt(modalInput.value)
}
modalSubmit.addEventListener('click', submitPrompt)
modalInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') submitPrompt()
})

document.getElementById('clear-log').addEventListener('click', () => {
  logEl.innerHTML = ''
})

document.getElementById('open-data').addEventListener('click', () => {
  api.openDataFolder()
})

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

const SETTING_FIELDS = [
  ['GARMIN_EMAIL', 'Garmin email'],
  ['GARMIN_PASSWORD', 'Garmin password'],
  ['AGE', 'Age'],
  ['WEIGHT_KG', 'Weight (kg)'],
  ['VO2MAX', 'VO2max'],
  ['TIMEZONE', 'Timezone (IANA)'],
  ['DEFAULT_LATITUDE', 'Fallback latitude'],
  ['DEFAULT_LONGITUDE', 'Fallback longitude'],
]

async function loadSettingsPanel() {
  const { settings, dataPath, sportTypes, defaultSportType } =
    await api.getSettings()
  document.getElementById('data-path').textContent = dataPath

  settingsPanel.innerHTML = ''

  // sport type as a combo select box, Rowing by default
  const sportLabel = document.createElement('label')
  sportLabel.textContent = 'Sport type'
  const sportSelect = document.createElement('select')
  sportSelect.dataset.key = 'SPORT_TYPE'
  for (const sport of sportTypes) {
    const option = document.createElement('option')
    option.value = sport.stravaType
    option.textContent = sport.label
    sportSelect.appendChild(option)
  }
  sportSelect.value = settings.SPORT_TYPE || defaultSportType
  sportSelect.addEventListener('change', persistSettings)
  sportLabel.appendChild(sportSelect)
  settingsPanel.appendChild(sportLabel)

  for (const [key, label] of SETTING_FIELDS) {
    const wrapper = document.createElement('label')
    if (key===null){
      settingsPanel.appendChild(document.createElement('div'))
      continue
    }
    wrapper.textContent = label
    const input = document.createElement('input')
    input.type = key.includes('PASSWORD') ? 'password' : 'text'
    input.value = settings[key] || ''
    input.dataset.key = key
    input.addEventListener('change', persistSettings)
    wrapper.appendChild(input)
    settingsPanel.appendChild(wrapper)
  }
}

async function persistSettings() {
  const settings = {}
  settingsPanel.querySelectorAll('input, select').forEach(field => {
    settings[field.dataset.key] = field.value
  })
  await api.saveSettings(settings)
  appendLog(
    'info',
    'Settings saved. Restart the app for FIT conversion settings to take effect.'
  )
}

document.getElementById('toggle-settings').addEventListener('click', () => {
  settingsPanel.classList.toggle('visible')
})

loadSettingsPanel()
