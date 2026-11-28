#!/bin/bash
# download-manager 运维脚本（在 NAS 上运行）
# 用法: ./manage.sh {status|start|stop|restart|logs|update|backup|prune|shell|psql}
set -e
BASE="$(cd "$(dirname "$0")" && pwd)"
cd "$BASE"

# 备份轮转默认值：环境变量 > .env > 默认值（10 份 / 2048 MB）
BACKUP_KEEP="${DM_BACKUP_KEEP:-$(grep -E '^DM_BACKUP_KEEP=' .env 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '\r')}"
BACKUP_MAX_MB="${DM_BACKUP_MAX_MB:-$(grep -E '^DM_BACKUP_MAX_MB=' .env 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '\r')}"
BACKUP_KEEP="${BACKUP_KEEP:-10}"
BACKUP_MAX_MB="${BACKUP_MAX_MB:-2048}"
case "$BACKUP_KEEP" in ''|*[!0-9]*)
  echo "警告：DM_BACKUP_KEEP='$BACKUP_KEEP' 非法，回退为 10" >&2; BACKUP_KEEP=10 ;;
esac
case "$BACKUP_MAX_MB" in ''|*[!0-9]*)
  echo "警告：DM_BACKUP_MAX_MB='$BACKUP_MAX_MB' 非法，回退为 2048" >&2; BACKUP_MAX_MB=2048 ;;
esac
[ "$BACKUP_KEEP" -ge 1 ] || BACKUP_KEEP=1
[ "$BACKUP_MAX_MB" -ge 1 ] || BACKUP_MAX_MB=1

# 统计目录占用（KB）
dir_kb() {
  local kb
  kb=$(du -sk "$1" 2>/dev/null | awk '{print $1}')
  echo "${kb:-0}"
}

# 备份轮转：只处理 backup/ 下形如 YYYYMMDD-HHMMSS 的目录，按时间从旧到新删除，
# 保留最近 KEEP 份且总量不超过 MAX_MB；受保护目录（刚生成的备份）永不删除。
# 用法: prune_backups <目录> <保留份数> <容量上限MB> [dry-run=1] [受保护目录]
prune_backups() {
  local dir="${1%/}" keep="$2" max_mb="$3" dry="${4:-0}" protect="${5%/}"
  [ -d "$dir" ] || return 0

  local list=() d n
  for d in "$dir"/*; do
    [ -d "$d" ] || continue
    [ -L "$d" ] && continue
    n="${d##*/}"
    case "$n" in
      [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]) list+=("$d") ;;
    esac
  done
  if [ "${#list[@]}" -eq 0 ]; then
    echo "  没有可轮转的时间戳备份目录"
    return 0
  fi

  # 按名称（时间戳）升序排列：旧 -> 新
  local sorted=() line
  while IFS= read -r line; do sorted+=("$line"); done < <(printf '%s\n' "${list[@]}" | sort)

  local total="${#sorted[@]}" used_kb=0 removed=0 idx kb hit
  # 1) 数量上限
  while [ "$total" -gt "$keep" ]; do
    hit=0
    for idx in "${!sorted[@]}"; do
      d="${sorted[$idx]}"
      [ -n "$d" ] || continue
      [ "$d" = "$protect" ] && continue
      if [ "$dry" = "1" ]; then
        echo "  [dry-run] 将删除（超数量）$d"
      else
        rm -rf -- "$d" && echo "  已删除（超数量）$d"
      fi
      unset 'sorted[idx]'
      total=$((total - 1)); removed=$((removed + 1)); hit=1
      break
    done
    [ "$hit" = "1" ] || break
  done

  # 2) 总量上限
  for d in "${sorted[@]}"; do
    [ -n "$d" ] || continue
    used_kb=$((used_kb + $(dir_kb "$d")))
  done
  local limit_kb=$((max_mb * 1024))
  while [ "$used_kb" -gt "$limit_kb" ] && [ "$total" -gt 1 ]; do
    hit=0
    for idx in "${!sorted[@]}"; do
      d="${sorted[$idx]}"
      [ -n "$d" ] || continue
      [ "$d" = "$protect" ] && continue
      kb=$(dir_kb "$d")
      if [ "$dry" = "1" ]; then
        echo "  [dry-run] 将删除（超容量）$d"
      else
        rm -rf -- "$d" && echo "  已删除（超容量）$d"
      fi
      unset 'sorted[idx]'
      used_kb=$((used_kb - kb)); total=$((total - 1)); removed=$((removed + 1)); hit=1
      break
    done
    [ "$hit" = "1" ] || break
  done

  if [ "$dry" = "1" ]; then
    echo "  轮转计划：现有 ${#list[@]} 份，拟删除 $removed 份（dry-run 未删除任何文件）"
  else
    if [ "$used_kb" -ge 1024 ]; then
      echo "  轮转完成：删除 $removed 份，保留 $total 份 / 约 $((used_kb / 1024)) MB"
    else
      echo "  轮转完成：删除 $removed 份，保留 $total 份 / 约 ${used_kb} KB"
    fi
  fi
}

CMD="${1:-status}"
case "$CMD" in
  status)
    docker compose ps
    echo
    echo "—— 访问地址 ——"
    echo "  主站    http://$(hostname -I | awk '{print $1}'):$(grep -E '^WEB_PORT=' .env | cut -d= -f2)"
    echo "  GM 后台 http://$(hostname -I | awk '{print $1}'):$(grep -E '^ADMIN_PORT=' .env | cut -d= -f2)"
    echo "  API     http://$(hostname -I | awk '{print $1}'):$(grep -E '^API_PORT=' .env | cut -d= -f2)/api/health"
    ;;
  start)   docker compose up -d && echo "已启动" ;;
  stop)    docker compose down && echo "已停止（数据卷保留）" ;;
  restart) docker compose restart && echo "已重启" ;;
  logs)    docker compose logs -f --tail=100 "${2:-api}" ;;
  shell)   docker exec -it dm-api sh ;;
  psql)
    DBU=$(grep -E '^DB_USER=' .env | cut -d= -f2)
    DBP=$(grep -E '^DB_PASSWORD=' .env | cut -d= -f2)
    DBN=$(grep -E '^DB_NAME=' .env | cut -d= -f2)
    docker exec -it dm-db mariadb -u"$DBU" -p"$DBP" "$DBN"
    ;;
  update)
    echo "==> 重新构建并滚动重启（源码更新后执行）"
    docker compose build
    docker compose up -d
    docker image prune -f
    echo "==> 完成"
    ;;
  backup)
    # 备份数据库 + 插件状态。数据目录不删除、不覆盖，按时间戳另存。
    TS=$(date +%Y%m%d-%H%M%S)
    OUT="$BASE/backup/$TS"
    mkdir -p "$OUT"
    DBU=$(grep -E '^DB_USER=' .env | cut -d= -f2)
    DBP=$(grep -E '^DB_PASSWORD=' .env | cut -d= -f2)
    DBN=$(grep -E '^DB_NAME=' .env | cut -d= -f2)
    docker exec dm-db sh -c "mariadb-dump -u'$DBU' -p'$DBP' --single-transaction --routines --triggers '$DBN'" > "$OUT/db.sql"
    tar czf "$OUT/plugins.tar.gz" -C "$BASE/data" plugins 2>/dev/null || true
    cp "$BASE/.env" "$OUT/env.backup"
    chmod 600 "$OUT/env.backup"
    echo "备份完成：$OUT"
    ls -lh "$OUT"
    echo
    echo "==> 轮转旧备份（保留最近 ${BACKUP_KEEP} 份，总量上限 ${BACKUP_MAX_MB} MB）"
    prune_backups "$BASE/backup" "$BACKUP_KEEP" "$BACKUP_MAX_MB" 0 "$OUT"
    echo
    echo "提示：MySQL 原始数据目录在 $BASE/data/mysql —— 停机冷备份请直接打包该目录。"
    ;;
  prune)
    # 单独执行轮转；加 --dry-run 只打印计划、不删除任何文件。
    DRY=0
    [ "${2:-}" = "--dry-run" ] && DRY=1
    echo "==> 备份目录：$BASE/backup（保留最近 ${BACKUP_KEEP} 份，总量上限 ${BACKUP_MAX_MB} MB）"
    if [ "$DRY" = "1" ]; then echo "    模式：dry-run，只打印计划"; fi
    prune_backups "$BASE/backup" "$BACKUP_KEEP" "$BACKUP_MAX_MB" "$DRY"
    ;;
  *)
    echo "用法: $0 {status|start|stop|restart|logs [服务]|update|backup|prune [--dry-run]|shell|psql}"
    exit 1
    ;;
esac
