<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useProjectStore } from "../stores/project";
import type { EmptyTrashResult, TrashUsage } from "../types";
import ConfirmDialog from "./ConfirmDialog.vue";

// Modkit's trash: how much it holds, and the only thing that ever empties it.
// Errors are shown here because the page's error banner needs a game folder set.

const store = useProjectStore();
const { busy } = storeToRefs(store);

const usage = ref<TrashUsage | null>(null);
const result = ref<EmptyTrashResult | null>(null);
const error = ref<string | null>(null);
const confirming = ref(false);
const emptying = ref(false);

async function load() {
  try {
    usage.value = await store.trashUsage();
  } catch (e) {
    error.value = String(e);
  }
}

onMounted(load);
// Other actions on this page move files to the trash; measure again once one ends.
watch(busy, (b) => {
  if (!b) void load();
});

async function empty() {
  confirming.value = false;
  emptying.value = true;
  result.value = null;
  error.value = null;
  try {
    result.value = await store.emptyTrash();
  } catch (e) {
    error.value = String(e);
  } finally {
    emptying.value = false;
  }
}

function size(n: number): string {
  const mb = n / 1024 ** 2;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(1)} MB`;
}

const items = (n: number) => `${n.toLocaleString()} item${n === 1 ? "" : "s"}`;

const holds = computed(() => {
  if (!usage.value) return "Measuring…";
  return usage.value.items ? `${size(usage.value.bytes)} in ${items(usage.value.items)}` : "Empty";
});
</script>

<template>
  <section class="guilloche rounded-xl border border-zinc-800 p-5">
    <div class="flex items-start justify-between gap-4">
      <div class="min-w-0">
        <h3 class="plate-title text-sm">Modkit's trash</h3>
        <p class="mt-1 text-sm text-zinc-400">
          Plugins, Shipments, language files and other files Modkit moved out of the way. They stay
          here until you empty it.
        </p>
        <dl class="mt-3 space-y-2 text-sm">
          <div class="flex gap-3">
            <dt class="w-32 shrink-0 text-zinc-500">Size</dt>
            <dd class="text-zinc-300">{{ holds }}</dd>
          </div>
          <div v-if="usage" class="flex gap-3">
            <dt class="w-32 shrink-0 text-zinc-500">Folder</dt>
            <dd class="min-w-0 break-all font-mono text-xs text-zinc-300">{{ usage.dir }}</dd>
          </div>
        </dl>
      </div>
      <button
        class="btn-outline shrink-0"
        :disabled="busy || !usage?.items"
        @click="confirming = true"
      >
        {{ emptying ? "Emptying…" : "Empty trash" }}
      </button>
    </div>

    <p
      v-if="result?.deleted"
      class="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300"
    >
      Deleted {{ items(result.deleted) }} and freed {{ size(result.freed_bytes) }}.
    </p>
    <p
      v-if="result?.failed.length"
      class="mt-3 whitespace-pre-wrap break-words rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200"
    >
      Could not delete:
      {{ result.failed.join("\n") }}
    </p>
    <p
      v-if="error"
      class="mt-3 whitespace-pre-wrap break-words rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200"
    >
      {{ error }}
    </p>

    <ConfirmDialog
      :open="confirming"
      title="Empty Modkit's trash?"
      confirm-label="Delete permanently"
      danger
      @confirm="empty"
      @cancel="confirming = false"
    >
      <p v-if="usage">
        This permanently deletes {{ items(usage.items) }} ({{ size(usage.bytes) }}), including any
        language files, plugins and Shipments you removed, and files Modkit replaced. You can't get
        them back afterwards.
      </p>
      <p class="mt-2">Your installed mods, patch backups and save backups are not touched.</p>
    </ConfirmDialog>
  </section>
</template>
