<template>
  <div class="modal-backdrop-archive" @click.self="$emit('close')">
    <div class="modal-folio" style="max-width: 760px;" role="dialog" aria-modal="true">
      <div class="modal-folio-header">
        <h2 style="margin: 0; font-size: 1.45rem;">
          <i class="fas fa-book-journal-whills" style="color: var(--crimson-seal); margin-right: 0.45rem;"></i>
          {{ isEditing ? t('modals.diary.editTitle') : t('modals.diary.createTitle') }}
        </h2>
        <button type="button" class="btn-archive btn-parchment btn-sm" @click="$emit('close')">
          <i class="fas fa-xmark"></i> {{ t('modals.close') }}
        </button>
      </div>

      <div v-if="errorMsg" class="archive-alert archive-alert-error">
        <i class="fas fa-triangle-exclamation"></i>
        <span>{{ errorMsg }}</span>
      </div>

      <form @submit.prevent="handleSubmit">
        <div class="form-group">
          <label class="form-label" for="diary-character">{{ t('modals.diary.characterLabel') }}</label>
          <select
            id="diary-character"
            v-model="form.character_id"
            class="form-select"
            :disabled="isEditing || Boolean(fixedCharacterId)"
            required
          >
            <option value="" disabled>{{ t('modals.diary.characterPlaceholder') }}</option>
            <option v-for="c in availableCharacters" :key="c.id" :value="c.id">
              {{ c.name }} — {{ c.race }} {{ c.class }} ({{ c.table_name || 'Campanha' }})
            </option>
          </select>
          <div class="form-hint">
            {{
              fixedCharacterId
                ? t('modals.diary.characterHintFixed')
                : t('modals.diary.characterHintSelect')
            }}
          </div>
        </div>

        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem;">
          <div class="form-group">
            <label class="form-label" for="diary-title">{{ t('modals.diary.titleLabel') }}</label>
            <input
              id="diary-title"
              v-model="form.title"
              type="text"
              class="form-input"
              :placeholder="t('modals.diary.titlePlaceholder')"
              required
            />
          </div>

          <div class="form-group">
            <label class="form-label" for="diary-session">{{ t('modals.diary.sessionLabel') }}</label>
            <input
              id="diary-session"
              v-model="form.session_label"
              type="text"
              class="form-input"
              :placeholder="t('modals.diary.sessionPlaceholder')"
            />
          </div>
        </div>

        <div class="form-group">
          <label class="form-label" for="diary-image">{{ t('modals.diary.imageLabel') }}</label>
          <div
            :class="['diary-dropzone', { dragging: isDragging }]"
            @click="fileInputRef?.click()"
            @dragover.prevent="isDragging = true"
            @dragleave.prevent="isDragging = false"
            @drop.prevent="onFileDrop"
          >
            <i class="fas fa-image diary-dropzone-icon"></i>
            <span class="diary-dropzone-text">
              {{ selectedFile ? selectedFile.name : 'Arraste uma imagem aqui ou clique para selecionar' }}
            </span>
            <span class="diary-dropzone-sub">
              {{ isEditing ? t('modals.diary.imageHintEdit') : t('modals.diary.imageHintCreate') }}
            </span>
          </div>
          <input
            id="diary-image"
            ref="fileInputRef"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            style="display: none;"
            @change="onFileSelect"
          />

          <div v-if="previewUrl" class="diary-modal-image-preview">
            <img :src="previewUrl" alt="Pré-visualização da imagem do diário" />
            <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
              <button
                v-if="selectedFile"
                type="button"
                class="btn-archive btn-parchment btn-sm"
                @click="clearSelectedFile"
              >
                <i class="fas fa-rotate-left"></i> {{ t('modals.diary.clearSelectedImageBtn') }}
              </button>
              <button
                v-if="hasExistingImage && !removeImage && !selectedFile"
                type="button"
                class="btn-archive btn-danger-outline btn-sm"
                @click="markImageForRemoval"
              >
                <i class="fas fa-trash-can"></i> {{ t('modals.diary.removeImageBtn') }}
              </button>
            </div>
          </div>

          <div
            v-else-if="hasExistingImage && removeImage"
            class="form-hint"
            style="color: var(--crimson-seal); margin-top: 0.45rem;"
          >
            <i class="fas fa-info-circle"></i> {{ t('modals.diary.imageMarkedForRemoval') }}
          </div>
        </div>

        <div class="form-group">
          <label class="form-label" for="diary-content">{{ t('modals.diary.contentLabel') }}</label>
          <textarea
            id="diary-content"
            v-model="form.content"
            class="form-textarea form-textarea-manuscript"
            rows="10"
            :placeholder="t('modals.diary.contentPlaceholder')"
            required
          ></textarea>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 0.75rem; margin-top: 1.5rem;">
          <button type="button" class="btn-archive btn-parchment" @click="$emit('close')">
            {{ t('modals.cancel') }}
          </button>
          <button type="submit" class="btn-archive btn-crimson" :disabled="submitting">
            <i class="fas fa-feather-pointed"></i>
            {{
              submitting
                ? t('modals.diary.saving')
                : isEditing
                  ? t('modals.diary.saveEdit')
                  : t('modals.diary.saveCreate')
            }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, reactive, ref } from 'vue';
import { apiFetch } from '../services/api.js';
import { t } from '../i18n/index.js';

const props = defineProps({
  entry: {
    type: Object,
    default: null
  },
  characters: {
    type: Array,
    default: () => []
  },
  fixedCharacterId: {
    type: [Number, String],
    default: null
  }
});

const emit = defineEmits(['close', 'saved']);

const isEditing = computed(() => Boolean(props.entry && props.entry.id));
const hasExistingImage = computed(() => Boolean(props.entry && props.entry.image_url));

const availableCharacters = computed(() => {
  return props.characters.filter((c) => c.can_write_diary !== false);
});

const form = reactive({
  character_id:
    props.fixedCharacterId ||
    (props.entry ? props.entry.character_id : availableCharacters.value[0]?.id || ''),
  title: props.entry?.title || '',
  session_label: props.entry?.session_label || '',
  content: props.entry?.content || ''
});

const fileInputRef = ref(null);
const selectedFile = ref(null);
const localPreviewUrl = ref('');
const removeImage = ref(false);
const isDragging = ref(false);
const submitting = ref(false);
const errorMsg = ref('');

const previewUrl = computed(() => {
  if (localPreviewUrl.value) return localPreviewUrl.value;
  if (hasExistingImage.value && !removeImage.value) return props.entry.image_url;
  return '';
});

function revokeLocalPreview() {
  if (localPreviewUrl.value) {
    URL.revokeObjectURL(localPreviewUrl.value);
    localPreviewUrl.value = '';
  }
}

function applyFile(file) {
  revokeLocalPreview();
  selectedFile.value = file || null;
  if (file) {
    removeImage.value = false;
    localPreviewUrl.value = URL.createObjectURL(file);
  }
}

function onFileSelect(e) {
  const file = e.target.files && e.target.files[0];
  applyFile(file);
}

function onFileDrop(e) {
  isDragging.value = false;
  const file = e.dataTransfer?.files && e.dataTransfer.files[0];
  if (file && file.type.startsWith('image/')) {
    applyFile(file);
  }
}

function clearSelectedFile() {
  revokeLocalPreview();
  selectedFile.value = null;
  if (fileInputRef.value) {
    fileInputRef.value.value = '';
  }
}

function markImageForRemoval() {
  clearSelectedFile();
  removeImage.value = true;
}

onBeforeUnmount(revokeLocalPreview);

async function handleSubmit() {
  errorMsg.value = '';
  submitting.value = true;

  try {
    const fd = new FormData();
    fd.append('title', form.title);
    fd.append('session_label', form.session_label);
    fd.append('content', form.content);

    if (selectedFile.value) {
      fd.append('image', selectedFile.value);
    }

    if (isEditing.value) {
      if (removeImage.value && !selectedFile.value) {
        fd.append('remove_image', 'true');
      }
      const res = await apiFetch(`/api/diaries/${props.entry.id}`, {
        method: 'PUT',
        body: fd
      });
      emit('saved', res.entry);
    } else {
      fd.append('character_id', String(form.character_id));
      const res = await apiFetch('/api/diaries', {
        method: 'POST',
        body: fd
      });
      emit('saved', res.entry);
    }
  } catch (err) {
    errorMsg.value = err.message || 'Falha ao salvar o registro do diário.';
  } finally {
    submitting.value = false;
  }
}
</script>
