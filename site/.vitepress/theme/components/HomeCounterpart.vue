<script setup lang="ts">
import { withBase } from 'vitepress'

// The screenshots arrive as slot content from site/scripts/sync-docs.mjs, which
// resolves and validates them like any other image in the docs.
defineProps<{ server: string }>()
</script>

<template>
  <section id="counterpart" class="home-section cp" aria-labelledby="cp-heading">
    <div class="home-wrap">
      <div class="cp__head">
        <p class="cp__eyebrow">
          <span class="cp__icon"><slot name="icon" /></span>
          <span class="cp__name">Counterpart</span>
          <span class="cp__kind">The open-source app for this server</span>
        </p>
        <h2 id="cp-heading" class="home-h2">Make the part that fits.</h2>
        <p class="home-lede">
          Scan an object with an iPhone Pro or iPad Pro, snap a photo with a ruler, or just describe the part.
          Counterpart builds it with the build123d code-CAD engine on your own Mac or Linux computer, shows you the
          exact sliced file from the top and the bed side, and prints it through <code>{{ server }}</code>.
        </p>
      </div>

      <div class="cp__stage">
        <slot />
      </div>

      <div class="cp__foot">
        <p class="cp__facts">
          <span>iPhone · iPad · Mac · Android · Linux</span>
          <span>No tracking, no telemetry</span>
          <span>GPL-3.0</span>
        </p>
        <div class="cp__actions">
          <a class="cp__btn cp__btn--primary" :href="withBase('/guide/counterpart')">How Counterpart works</a>
          <a class="cp__btn" href="https://testflight.apple.com/join/S4tExVzp">iPhone &amp; iPad beta</a>
          <a class="cp__btn" href="https://github.com/DMontgomery40/scan-to-make/releases">Mac, Android &amp; Linux</a>
          <a class="home-link cp__site" href="https://counterpart.dtmont.com/">counterpart.dtmont.com</a>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.cp__head {
  max-width: 760px;
}

.cp__eyebrow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  margin: 0 0 18px;
}

.cp__icon {
  display: inline-flex;
  width: 36px;
  height: 36px;
  flex: none;
}

.cp__name {
  font-size: 1.0625rem;
  font-weight: 760;
  font-stretch: 112%;
  color: var(--vp-c-text-1);
}

.cp__kind {
  font-size: 0.9375rem;
  color: var(--vp-c-text-3);
}

.cp__head .home-lede code {
  font-family: var(--vp-font-family-mono);
  font-size: 0.86em;
  color: var(--vp-c-text-1);
}

/* The stage: always graphite, because the app's own screens are dark. */
.cp__stage {
  --cp-gap: clamp(20px, 3.2vw, 44px);
  position: relative;
  margin: 44px 0 0;
  padding: clamp(28px, 4vw, 52px) clamp(20px, 4vw, 56px) clamp(22px, 3vw, 36px);
  border-radius: 28px;
  background:
    radial-gradient(60% 70% at 50% -18%, rgba(255, 122, 47, 0.16), transparent 70%),
    linear-gradient(180deg, #1f2127 0%, #0d0e11 100%);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06), 0 24px 48px -28px rgba(10, 14, 20, 0.55);
  display: grid;
  grid-template-columns: minmax(0, 0.62fr) minmax(0, 1.12fr) minmax(0, 0.62fr);
  gap: var(--cp-gap);
  align-items: stretch;
  max-width: 1116px;
  margin-inline: auto;
}

.cp__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 20px 32px;
  margin: 32px auto 0;
  max-width: 1116px;
}

.cp__facts {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 12px;
  margin: 0;
  font-size: 0.9375rem;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

/* Each separator rides on the end of the item before it, so a wrapped line
   never starts with a dot. */
.cp__facts span {
  white-space: nowrap;
}

.cp__facts span:not(:last-child)::after {
  content: '·';
  margin-left: 12px;
  color: var(--vp-c-text-3);
}

.cp__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
}

.cp__btn {
  display: inline-flex;
  align-items: center;
  min-height: 42px;
  padding: 0 18px;
  border-radius: 10px;
  font-size: 15px;
  font-weight: 660;
  font-stretch: 106%;
  color: var(--vp-c-text-1);
  border: 1px solid var(--vp-c-border);
  transition: background-color 0.2s, border-color 0.2s;
}

.cp__btn:hover {
  border-color: var(--vp-c-text-3);
}

.cp__btn--primary {
  color: var(--vp-button-brand-text);
  background: var(--vp-button-brand-bg);
  border-color: var(--vp-button-brand-bg);
}

.cp__btn--primary:hover {
  background: var(--vp-button-brand-hover-bg);
  border-color: var(--vp-button-brand-hover-bg);
}

.cp__site {
  margin-left: 6px;
  font-size: 15px;
}

/* Narrow screens: the Mac sheet across the top, the two phones side by side. */
@media (max-width: 760px) {
  .cp__stage {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    grid-template-areas: 'mac mac' 'left right';
    row-gap: 32px;
    border-radius: 22px;
  }

  .cp__foot {
    flex-direction: column;
    align-items: stretch;
  }

  .cp__actions {
    flex-direction: column;
    align-items: stretch;
  }

  .cp__btn {
    justify-content: center;
  }

  .cp__site {
    margin: 6px 0 0;
    text-align: center;
  }
}
</style>
