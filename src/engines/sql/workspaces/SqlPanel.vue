<script setup>
import { ref, computed } from 'vue'
import { EditorView, keymap } from '@codemirror/view'
import { Prec } from '@codemirror/state'
import BaseButton from '../../../components/base/BaseButton.vue'
import BaseIcon from '../../../components/base/BaseIcon.vue'
import BaseSelect from '../../../components/base/BaseSelect.vue'
import CodeEditor from '../../../components/base/CodeEditor.vue'
import Resizer from '../../../components/base/Resizer.vue'
import SegmentedControl from '../../../components/base/SegmentedControl.vue'
import StateMessage from '../../../components/base/StateMessage.vue'
import TabStrip from '../../../components/base/TabStrip.vue'
import SqlMessages from './SqlMessages.vue'
import SqlResultGrid from './SqlResultGrid.vue'
import { resultColumns } from './resultColumns.js'
import { runSql, cancelSql, explainSql, formatSql, outcome, endTransaction, showResult } from './runSql.js'
import { resultsOf, resultChoices } from './resultSets.js'
import { showToast } from '../../../stores/toast'
import SqlPlan from './SqlPlan.vue'
import SqlQueryLibrary from './SqlQueryLibrary.vue'
import FlexSpacer from '../../../components/base/FlexSpacer.vue'
import { openModal } from '../../../stores/modals'
import { engineOf } from '../../index.js'
import { engineLabel } from '../../../data/connectionOptions.js'

// A SQL editor with its toolbar, results and status line. `sql` is the editor's text
// (v-model:sql — the tab's lasting state); `run` is its runs (createSqlRun), written in
// place. `server` (`{ version, encoding }`) fills the status line when known. The
// default slot is a line above the toolbar; `toolbar-start` goes at the toolbar's left
// edge (the table tab's Filter / SQL switch).
const props = defineProps({
  sql:    { type: String, required: true },
  run:    { type: Object, required: true },
  server: { type: Object, default: null },
})
const emit = defineEmits(['update:sql'])
const setSql = (text) => emit('update:sql', text)
const exportQuery = () => openModal(engineOf(props.run).sql.modals.export, { connId: props.run.connectionId, engine: props.run.engine, database: props.run.database, query: props.sql })

// Manual: runs go into one transaction, begun by the first of them, until Commit or
// Rollback. The switch holds still while one is open.
const txnOptions = computed(() => {
  const title = props.run.txId ? 'Commit or roll back first' : undefined
  return [
    { value: 'auto', label: 'Auto-commit', disabled: !!props.run.txId, title },
    { value: 'manual', label: 'Manual', disabled: !!props.run.txId, title },
  ]
})

// The result the grid shows: the run's main one, or whichever of its others was picked.
const shown = computed(() => props.run.result && (resultsOf(props.run.result)[props.run.shown] ?? props.run.result))
const choices = computed(() => (props.run.result ? resultChoices(props.run.result) : []))
const columns = computed(() => shown.value && resultColumns(shown.value.columns))

const editor = ref(null)
const editorHeight = ref(180)
const rtab = ref('Result')
const cursor = ref({ line: 1, col: 1 })
const library = ref(null)   // which view of the query library is open, if any

function execute(sql = props.sql) {
  rtab.value = 'Result'
  return runSql(props.run, sql)
}

function explain() {
  rtab.value = 'Explain'
  return explainSql(props.run, props.sql)
}

async function format() {
  const { sql, reason } = await formatSql(props.run, props.sql)
  if (reason) showToast(reason)
  else setSql(sql)
}

function runSelection() {
  const { state } = editor.value.getView()
  const { from, to } = state.selection.main
  return execute(from === to ? undefined : state.sliceDoc(from, to))
}

// Mod-Enter runs the query; high precedence so the editor's own newline binding
// doesn't take it first.
const editorExtensions = [
  Prec.high(keymap.of([{ key: 'Mod-Enter', run: () => { execute(); return true } }])),
  EditorView.updateListener.of((update) => {
    if (!update.selectionSet) return
    const head = update.state.selection.main.head
    const line = update.state.doc.lineAt(head)
    cursor.value = { line: line.number, col: head - line.from + 1 }
  }),
]

const rtabs = computed(() => [
  { value: 'Result', label: 'Result', count: shown.value?.rows.length },
  { value: 'Messages', label: 'Messages', count: props.run.messages.length },
  { value: 'Explain', label: 'Explain' },
])

const summary = computed(() => {
  const r = shown.value
  if (!r) return 'No results'
  if (r.rowsAffected != null) return outcome(r)
  const rows = `${r.rows.length} row${r.rows.length === 1 ? '' : 's'}`
  return r.truncated ? `${rows} (first rows only — the result was capped)` : rows
})
</script>

<template>
  <div class="sql-sql">
    <slot />
    <div class="qbar">
      <slot name="toolbar-start" />
      <BaseButton variant="ghost" icon="run" class="run" :disabled="run.running || !sql.trim()" @click="execute()">
        {{ run.running ? 'Running…' : 'Run' }} <span class="kbd">⌘↵</span>
      </BaseButton>
      <BaseButton variant="ghost" icon="run" :disabled="run.running" title="Run the selected text" @click="runSelection">Run selection</BaseButton>
      <BaseButton variant="ghost" icon="exScan" :disabled="run.explaining || !sql.trim()" :title="`Show how ${engineLabel(run.engine)} runs this query`" @click="explain">Explain</BaseButton>
      <BaseButton variant="ghost" icon="close" :disabled="!run.running && !run.explaining" title="Stop the running query" @click="cancelSql(run)">Cancel</BaseButton>
      <span class="qsep"></span>
      <BaseButton variant="ghost" icon="textType" class="qbar-hide-sm" :disabled="run.running || !sql.trim()" title="Lay the SQL out one clause per line" @click="format">Format</BaseButton>
      <BaseButton v-if="engineOf(run).sql.modals.export" variant="ghost" icon="export" class="qbar-hide-sm" :disabled="!sql.trim()" title="Export every row this query returns" @click="exportQuery" />
      <BaseButton variant="ghost" icon="history" class="qbar-hide-sm" title="Queries run on this connection" @click="library = 'history'" />
      <BaseButton variant="ghost" icon="save" class="qbar-hide-sm" title="Save or open a saved query" @click="library = 'saved'" />
      <span class="qsep"></span>
      <SegmentedControl :model-value="run.txn ?? 'auto'" :options="txnOptions" variant="subtle" @update:model-value="run.txn = $event" />
      <template v-if="run.txn === 'manual'">
        <BaseButton variant="ghost" icon="check" :disabled="!run.txId || run.running" title="Make this transaction's changes permanent" @click="endTransaction(run, true)">Commit</BaseButton>
        <BaseButton variant="ghost" icon="undo" :disabled="!run.txId || run.running" title="Undo everything since the transaction began" @click="endTransaction(run, false)">Rollback</BaseButton>
      </template>
    </div>

    <CodeEditor
      ref="editor"
      :model-value="sql"
      @update:model-value="setSql"
      class="sql-editor"
      :style="{ height: editorHeight + 'px' }"
      language="sql"
      :extensions="editorExtensions"
    />
    <Resizer v-model="editorHeight" axis="y" :min="80" :max="520" />

    <div class="rtabs">
      <TabStrip v-model="rtab" :options="rtabs" />
      <BaseSelect v-if="rtab === 'Result' && choices.length > 1" class="result-pick" size="sm" variant="ghost" :model-value="run.shown" :options="choices" @update:model-value="showResult(run, $event)" />
    </div>
    <div class="sql-results">
      <SqlMessages v-if="rtab === 'Messages'" :messages="run.messages" />
      <SqlPlan v-else-if="rtab === 'Explain'" :engine="run.engine" :plan="run.plan ?? null" :error="run.planError ?? null" :explaining="!!run.explaining" />
      <StateMessage v-else-if="run.error" mode="error" :message="run.error" />
      <StateMessage v-else-if="run.running && !run.result" mode="loading" />
      <template v-else-if="shown">
        <StateMessage v-if="shown.rowsAffected != null" mode="empty" :label="outcome(shown)" />
        <StateMessage v-else-if="!shown.rows.length" mode="empty" label="The query returned no rows" />
        <SqlResultGrid v-else :columns="columns.keys" :column-info="columns.info" :rows="shown.rows" :selection="run.selection" />
      </template>
      <StateMessage v-else mode="empty" label="Run a query to see its results (⌘↵)" />
    </div>

    <SqlQueryLibrary
      v-if="library"
      :engine="run.engine"
      :connection-id="run.connectionId"
      :sql="sql"
      :view="library"
      @load="setSql"
      @close="library = null"
    />

    <div class="sql-footer">
      <span>{{ summary }}</span>
      <span v-if="shown" class="fitem"><BaseIcon name="clock" :size="14" /> {{ shown.elapsedMs }} ms</span>
      <span v-if="run.txId" class="fitem txn-open">● Transaction open</span>
      <span v-else>{{ run.txn === 'manual' ? 'Manual' : 'Auto-commit' }}</span>
      <FlexSpacer />
      <span>Ln {{ cursor.line }}, Col {{ cursor.col }}</span>
      <template v-if="server">
        <span>{{ server.encoding }}</span>
        <span>{{ engineLabel(run.engine) }} {{ server.version }}</span>
      </template>
    </div>
  </div>
</template>

<style scoped>
.sql-sql { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.sql-editor { flex: none; }
.rtabs { display: flex; align-items: center; flex: none; border-bottom: 1px solid var(--border); }
.result-pick { margin-left: auto; margin-right: 8px; }
.sql-results { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.sql-footer {
  display: flex; align-items: center; gap: 16px; flex: none;
  padding: 4px 12px; font-size: 12px; color: var(--text-dim);
  border-top: 1px solid var(--border); background: var(--bg-panel);
}
.fitem { display: flex; align-items: center; gap: 6px; }
.txn-open { color: var(--warn); }
</style>
<style scoped src="../../../components/workspace/WorkspaceToolbar.css"></style>
