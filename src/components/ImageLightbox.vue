<template>
  <teleport to="body">
    <div
      v-if="src"
      class="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      @click="$emit('close')"
    >
      <div class="lightbox-content" @click.stop>
        <img :src="src" :alt="caption || 'Ilustração do diário'" />
        <div style="display: flex; align-items: center; gap: 1rem;">
          <span v-if="caption" class="lightbox-caption">{{ caption }}</span>
          <button type="button" class="btn-archive btn-sm" @click="$emit('close')">
            <i class="fas fa-xmark"></i> {{ t('modals.close') }}
          </button>
        </div>
      </div>
    </div>
  </teleport>
</template>

<script setup>
import { onBeforeUnmount, onMounted } from 'vue';
import { t } from '../i18n/index.js';

defineProps({
  src: {
    type: String,
    default: ''
  },
  caption: {
    type: String,
    default: ''
  }
});

const emit = defineEmits(['close']);

function onKeyDown(e) {
  if (e.key === 'Escape') {
    emit('close');
  }
}

onMounted(() => window.addEventListener('keydown', onKeyDown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown));
</script>
