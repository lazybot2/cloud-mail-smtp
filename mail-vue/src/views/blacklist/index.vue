<template>
  <div class="blacklist-page">
    <div class="toolbar">
      <el-input
        v-model="params.keyword"
        :placeholder="t('blacklistSearch')"
        clearable
        class="search-input"
        @keyup.enter="onSearch"
        @clear="onSearch"
      />
      <el-button type="primary" @click="onSearch">{{ t('search') }}</el-button>
      <el-button @click="getList">{{ t('refresh') }}</el-button>
      <span class="tip">{{ t('blacklistTip') }}</span>
    </div>

    <el-table
      v-loading="loading"
      :data="list"
      stripe
      style="width: 100%"
      empty-text
    >
      <el-table-column prop="email" :label="t('blacklistEmail')" min-width="240" />
      <el-table-column :label="t('blacklistReason')" width="140">
        <template #default="{ row }">
          <el-tag size="small" type="danger" effect="plain">{{ reasonLabel(row.reason) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="source" :label="t('blacklistSource')" width="110" />
      <el-table-column prop="count" :label="t('blacklistCount')" width="90" align="center" />
      <el-table-column prop="firstTime" :label="t('blacklistFirstTime')" width="180" />
      <el-table-column prop="lastTime" :label="t('blacklistLastTime')" width="180" />
      <el-table-column :label="t('operations')" width="120" fixed="right">
        <template #default="{ row }">
          <el-button type="danger" link size="small" @click="onDelete(row)">
            {{ t('delete') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>

    <div class="pagination">
      <el-pagination
        v-model:current-page="params.page"
        v-model:page-size="params.size"
        :page-sizes="[20, 50, 100, 200]"
        :total="total"
        layout="total, sizes, prev, pager, next, jumper"
        background
        @size-change="getList"
        @current-change="getList"
      />
    </div>
  </div>
</template>

<script setup>
import {ref, reactive, onMounted} from "vue";
import {ElMessage, ElMessageBox} from "element-plus";
import {blacklistList, blacklistDelete} from "@/request/blacklist.js";
import {useI18n} from "vue-i18n";

defineOptions({name: 'blacklist'})

const {t} = useI18n()
const loading = ref(false)
const list = ref([])
const total = ref(0)
const params = reactive({
  keyword: '',
  page: 1,
  size: 50
})

function reasonLabel(reason) {
  const map = {
    hard_bounce: t('reasonHardBounce'),
    blocked: t('reasonBlocked'),
    invalid_email: t('reasonInvalidEmail'),
    error: t('reasonError'),
    suppressed: t('reasonSuppressed'),
    complained: t('reasonComplained'),
    failed: t('reasonFailed')
  }
  return map[reason] || reason || '-'
}

function getList() {
  loading.value = true
  blacklistList(params).then(data => {
    list.value = data?.list || []
    total.value = data?.total || 0
    loading.value = false
  }).catch(() => {
    loading.value = false
  })
}

function onSearch() {
  params.page = 1
  getList()
}

async function onDelete(row) {
  try {
    await ElMessageBox.confirm(t('blacklistDeleteConfirm', {email: row.email}), {
      confirmButtonText: t('confirm'),
      cancelButtonText: t('cancel'),
      type: 'warning'
    })
  } catch {
    return
  }
  blacklistDelete([row.id]).then(() => {
    ElMessage({message: t('blacklistDeleted'), type: 'success'})
    getList()
  })
}

onMounted(() => {
  getList()
})
</script>

<style scoped>
.blacklist-page {
  padding: 16px;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  flex-wrap: wrap;
}
.search-input {
  width: 260px;
}
.tip {
  margin-left: auto;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.pagination {
  display: flex;
  justify-content: flex-end;
  margin-top: 16px;
}
</style>
