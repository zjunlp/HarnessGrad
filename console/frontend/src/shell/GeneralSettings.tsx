import { useState } from 'react'
import type { ReactNode } from 'react'
import SegmentedControl from '../components/primitives/SegmentedControl'
import Select from '../components/primitives/Select'
import { densities, densityLabel, usePreferences } from '../core/preferences'
import type { LanguageChoice, ThemeChoice } from '../core/preferences'

const themes: readonly ThemeChoice[] = ['light', 'dark', 'ink', 'system']

function Row({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <div className="settings__row">
      <div className="settings__label"><b>{label}</b><span>{hint}</span></div>
      <div className="settings__control">{children}</div>
    </div>
  )
}

export default function GeneralSettings() {
  const { t, languageChoice, setLanguage, theme, setTheme, font, setFont, density, setDensity } = usePreferences()
  const [fontDraft, setFontDraft] = useState<string | null>(null)
  const themeLabels: Record<ThemeChoice, string> = {
    light: t('Light', '浅色'), dark: t('Dark', '深色'),
    ink: t('High contrast', '高对比'), system: t('System', '跟随系统'),
  }

  return (
    <>
      <Row label={t('Language', '语言')} hint={t('Choose the language for the Console interface', '选择控制台界面的显示语言')}>
        <Select className="input max-w-full" id="sh-language" aria-label={t('Language', '语言')}
          value={languageChoice} onValueChange={value => setLanguage(value as LanguageChoice)}
          options={[
            { value: 'auto', label: t('Browser language', '跟随浏览器') },
            { value: 'en', label: 'English' },
            { value: 'zh', label: '中文' },
          ]} />
      </Row>
      <Row label={t('Appearance', '外观')} hint={t('Follow the system’s light or dark theme', '跟随系统切换深浅色')}>
        <SegmentedControl id="sh-theme" label={t('Appearance', '外观')} selection={theme}>
          {themes.map(option => (
            <button key={option} type="button" className="btn btn--sm" data-theme={option} aria-pressed={theme === option}
              onClick={() => setTheme(option)}>{themeLabels[option]}</button>
          ))}
        </SegmentedControl>
      </Row>
      <Row label={t('Density', '界面密度')} hint={t('Adjust the spacing of controls, cards, and lists', '调整控件、卡片和列表的间距')}>
        <SegmentedControl id="sh-density" label={t('Density', '界面密度')} selection={density}>
          {densities.map(option => (
            <button key={option} type="button" className="btn btn--sm" data-density={option} aria-pressed={density === option}
              onClick={() => setDensity(option)}>{densityLabel(option, t)}</button>
          ))}
        </SegmentedControl>
      </Row>
      <Row label={t('Font size', '字号')} hint={t('Only affects Console text, separate from chart labels', '只影响控制台文字字号')}>
        <div className="flex items-center gap-2">
          <input className="input w-22 text-right" id="sh-font" type="number" min={11} max={17}
            aria-label={t('Font size', '字号')} value={fontDraft ?? String(font)}
            onChange={event => setFontDraft(event.target.value)}
            onBlur={() => {
              if (fontDraft !== null) setFont(Number(fontDraft))
              setFontDraft(null)
            }}
            onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
          <span className="field__hint">px</span>
        </div>
      </Row>
    </>
  )
}
