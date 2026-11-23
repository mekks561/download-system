import React, { useState, useEffect, useCallback } from 'react';
import { Card, CardContent } from './ui/shadcn/Card';
import { Badge } from './ui/shadcn/Badge';
import { useToast } from './Toast';
import { API_BASE_URL } from '../constants/api';
import { formatBytes, formatDate } from '../utils/format';

interface FileOption {
  id: number;
  name: string;
  size: number;
  isDirectory: boolean;
  source: 'download' | 'upload';
}

interface Share {
  id: number;
  fileId: number;
  token: string;
  password: string | null;
  expiresAt: string | null;
  downloadLimit: number | null;
  downloadCount: number;
  status: 'active' | 'disabled' | 'expired';
  createdAt: string;
}

interface ShareManagerProps {
  isOpen: boolean;
  onClose: () => void;
}

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  message?: string;
}

const ShareManager: React.FC<ShareManagerProps> = ({ isOpen, onClose }) => {
  const { showToast } = useToast();
  const [shares, setShares] = useState<Share[]>([]);
  const [files, setFiles] = useState<FileOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [selectedFile, setSelectedFile] = useState<number | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [shareSettings, setShareSettings] = useState({
    password: '',
    expires_in_hours: 24,
    max_downloads: 10,
  });
  const [newShareUrl, setNewShareUrl] = useState('');

  const shareUrl = (share: Share) => `${window.location.origin}/share/${share.token}`;
  const fileName = (fileId: number) => files.find((f) => f.id === fileId)?.name ?? `文件 #${fileId}`;
  const fileSize = (fileId: number) => files.find((f) => f.id === fileId)?.size ?? 0;

  const fetchShares = useCallback(async () => {
    setLoading(true);
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${API_BASE_URL}/shares`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await response.json()) as ApiResponse<Share[]>;
      if (data.success && data.data) {
        setShares(data.data);
      }
    } catch (error) {
      console.error('获取分享列表失败:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchFiles = useCallback(async () => {
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${API_BASE_URL}/files`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await response.json()) as ApiResponse<Array<FileOption & { sourceId: number | null }>>;
      if (data.success && data.data) {
        // 分享只支持已登记实体文件的下载域文件（上传登记为二期）
        setFiles(data.data.filter((file) => !file.isDirectory && file.source === 'download'));
      }
    } catch (error) {
      console.error('获取文件列表失败:', error);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      void fetchShares();
      void fetchFiles();
    }
  }, [isOpen, fetchShares, fetchFiles]);

  const createShare = async () => {
    if (!selectedFile) {
      showToast('请选择要分享的文件', 'warning');
      return;
    }
    if (shareSettings.password && shareSettings.password.length < 4) {
      showToast('访问密码至少 4 位', 'warning');
      return;
    }

    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${API_BASE_URL}/shares`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          fileId: selectedFile,
          password: shareSettings.password || undefined,
          expiresAt:
            shareSettings.expires_in_hours > 0
              ? new Date(Date.now() + shareSettings.expires_in_hours * 3600 * 1000).toISOString()
              : undefined,
          downloadLimit: shareSettings.max_downloads > 0 ? shareSettings.max_downloads : undefined,
        }),
      });

      const data = (await response.json()) as ApiResponse<Share>;
      if (data.success && data.data) {
        setNewShareUrl(shareUrl(data.data));
        void fetchShares();
        setShowCreate(false);
        resetForm();
        showToast('分享链接创建成功', 'success');
      } else {
        showToast(data.message || '创建分享失败', 'error');
      }
    } catch (error) {
      console.error('创建分享失败:', error);
      showToast('创建分享失败', 'error');
    }
  };

  const handleConfirmDelete = async () => {
    if (deleteConfirmId === null) return;
    setIsDeleting(true);
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${API_BASE_URL}/shares/${deleteConfirmId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });

      const data = (await response.json()) as ApiResponse<unknown>;
      if (data.success) {
        void fetchShares();
        showToast('分享链接已删除', 'success');
      } else {
        showToast(data.message || '删除分享失败', 'error');
      }
    } catch (error) {
      console.error('删除分享失败:', error);
      showToast('删除分享失败', 'error');
    } finally {
      setIsDeleting(false);
      setDeleteConfirmId(null);
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast('链接已复制到剪贴板', 'success');
    } catch {
      showToast('复制失败，请手动复制', 'error');
    }
  };

  const toggleShareStatus = async (share: Share) => {
    const nextStatus = share.status === 'active' ? 'disabled' : 'active';
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${API_BASE_URL}/shares/${share.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ status: nextStatus }),
      });

      const data = (await response.json()) as ApiResponse<Share>;
      if (data.success && data.data) {
        setShares((prev) => prev.map((s) => (s.id === share.id ? { ...s, ...data.data } : s)));
        showToast(data.message || '状态已更新', 'success');
      } else {
        showToast(data.message || '操作失败', 'error');
      }
    } catch {
      showToast('操作失败', 'error');
    }
  };

  const resetForm = () => {
    setSelectedFile(null);
    setShareSettings({ password: '', expires_in_hours: 24, max_downloads: 10 });
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={onClose}>
      <div className="w-[900px] max-w-[90vw] max-h-[90vh] bg-white rounded-xl shadow-xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex justify-between items-center px-6 py-5 border-b border-gray-100 bg-gray-50">
          <h2 className="text-xl font-semibold text-gray-900">🔗 文件分享管理</h2>
          <button onClick={onClose} className="w-8 h-8 bg-red-50 text-red-500 rounded-lg text-xl flex items-center justify-center font-bold hover:bg-red-100 transition-colors">
            ×
          </button>
        </div>

        <div className="flex gap-3 px-6 py-4 border-b border-gray-100">
          <button
            onClick={() => setShowCreate(true)}
            className="px-5 py-2.5 bg-blue-500 text-white rounded-lg text-sm font-medium hover:bg-blue-600 transition-colors"
          >
            ➕ 创建分享链接
          </button>
          <button
            onClick={() => void fetchShares()}
            disabled={loading}
            className="px-5 py-2.5 bg-white text-gray-600 border border-gray-200 rounded-lg text-sm font-medium hover:bg-gray-50 transition-colors disabled:opacity-50"
          >
            🔄 刷新
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          {loading ? (
            <div className="text-center py-15 text-gray-500">加载中...</div>
          ) : shares.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-15 text-gray-400">
              <span className="text-5xl mb-4">🔗</span>
              <p>暂无分享链接</p>
              <button
                onClick={() => setShowCreate(true)}
                className="mt-4 px-5 py-2.5 bg-blue-500 text-white rounded-lg text-sm font-medium hover:bg-blue-600 transition-colors"
              >
                创建第一个分享链接
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {shares.map((share) => (
                <Card key={share.id} className="border-gray-100">
                  <CardContent className="p-4">
                    <div className="flex justify-between items-start mb-3">
                      <div className="flex-1">
                        <div className="font-semibold text-gray-900 text-sm">{fileName(share.fileId)}</div>
                        <div className="text-xs text-gray-500 mt-1">📄 {formatBytes(fileSize(share.fileId))}</div>
                      </div>
                      <Badge className={share.status === 'active' ? 'bg-emerald-500 hover:bg-emerald-600' : 'bg-gray-500 hover:bg-gray-600'}>
                        {share.status === 'active' ? '✓ 有效' : '✗ 已失效'}
                      </Badge>
                    </div>

                    <div className="flex gap-2 mb-3">
                      <input
                        type="text"
                        className="flex-1 px-3 py-2 border border-gray-200 rounded-lg text-xs bg-white"
                        value={shareUrl(share)}
                        readOnly
                      />
                      <button
                        onClick={() => { void copyToClipboard(shareUrl(share)); }}
                        className="px-4 py-2 bg-emerald-500 text-white rounded-lg text-xs font-medium hover:bg-emerald-600 transition-colors whitespace-nowrap"
                      >
                        📋 复制
                      </button>
                    </div>

                    <div className="grid grid-cols-2 gap-2 mb-3 text-xs text-gray-500">
                      <div>
                        <span className="font-medium">下载：</span>
                        <span>{share.downloadCount} / {share.downloadLimit ?? '不限'}</span>
                      </div>
                      <div>
                        <span className="font-medium">密码：</span>
                        <span>{share.password ? '✓ 有' : '无'}</span>
                      </div>
                      <div>
                        <span className="font-medium">过期：</span>
                        <span>{share.expiresAt ? formatDate(share.expiresAt) : '永久'}</span>
                      </div>
                      <div>
                        <span className="font-medium">创建：</span>
                        <span>{formatDate(share.createdAt)}</span>
                      </div>
                    </div>

                    <div className="flex justify-end gap-2">
                      <button
                        onClick={() => { void toggleShareStatus(share); }}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                          share.status === 'active'
                            ? 'bg-amber-100 text-amber-600 hover:bg-amber-200'
                            : 'bg-emerald-100 text-emerald-600 hover:bg-emerald-200'
                        }`}
                      >
                        {share.status === 'active' ? '⏸️ 禁用' : '▶️ 启用'}
                      </button>
                      <button
                        onClick={() => setDeleteConfirmId(share.id)}
                        className="px-3 py-1.5 bg-red-100 text-red-600 rounded-md text-xs font-medium hover:bg-red-200 transition-colors"
                      >
                        🗑 删除
                      </button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>

        {showCreate && (
          <div className="px-6 py-5 border-t border-gray-100 bg-gray-50">
            <h3 className="text-lg font-semibold text-gray-900 mb-4">创建分享链接</h3>

            <div className="mb-4">
              <label className="block text-sm font-semibold text-gray-900 mb-2">选择文件 *</label>
              <select
                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white"
                value={selectedFile || ''}
                onChange={(e) => setSelectedFile(Number(e.target.value))}
              >
                <option value="">请选择文件</option>
                {files.map((file) => (
                  <option key={file.id} value={file.id}>
                    {file.name} ({formatBytes(file.size)})
                  </option>
                ))}
              </select>
            </div>

            <div className="mb-4">
              <label className="block text-sm font-semibold text-gray-900 mb-2">访问密码（可选，至少 4 位）</label>
              <input
                type="password"
                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                value={shareSettings.password}
                onChange={(e) => setShareSettings({ ...shareSettings, password: e.target.value })}
                placeholder="留空则无密码保护"
              />
            </div>

            <div className="grid grid-cols-2 gap-4 mb-6">
              <div>
                <label className="block text-sm font-semibold text-gray-900 mb-2">有效期（小时，0 为永久）</label>
                <input
                  type="number"
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  value={shareSettings.expires_in_hours}
                  onChange={(e) => setShareSettings({ ...shareSettings, expires_in_hours: parseInt(e.target.value) || 0 })}
                  min="0"
                />
              </div>

              <div>
                <label className="block text-sm font-semibold text-gray-900 mb-2">最大下载次数（0 为不限）</label>
                <input
                  type="number"
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  value={shareSettings.max_downloads}
                  onChange={(e) => setShareSettings({ ...shareSettings, max_downloads: parseInt(e.target.value) || 0 })}
                  min="0"
                />
              </div>
            </div>

            <div className="flex justify-end gap-3">
              <button
                onClick={() => {
                  setShowCreate(false);
                  resetForm();
                }}
                className="px-5 py-2.5 bg-white text-gray-600 border border-gray-200 rounded-lg text-sm font-medium hover:bg-gray-50 transition-colors"
              >
                取消
              </button>
              <button
                onClick={() => void createShare()}
                className="px-5 py-2.5 bg-blue-500 text-white rounded-lg text-sm font-medium hover:bg-blue-600 transition-colors"
              >
                创建分享
              </button>
            </div>
          </div>
        )}

        {deleteConfirmId !== null && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setDeleteConfirmId(null)}>
            <div className="bg-white rounded-xl p-6 max-w-sm w-[90%] shadow-xl" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-lg font-semibold text-gray-900 mb-2">确认删除</h3>
              <p className="text-sm text-gray-500 mb-5">确定要删除这个分享链接吗？此操作不可撤销。</p>
              <div className="flex gap-3 justify-end">
                <button
                  onClick={() => setDeleteConfirmId(null)}
                  disabled={isDeleting}
                  className="px-5 py-2.5 bg-white text-gray-600 border border-gray-200 rounded-lg text-sm font-medium hover:bg-gray-50 transition-colors disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  onClick={() => void handleConfirmDelete()}
                  disabled={isDeleting}
                  className="px-5 py-2.5 bg-red-500 text-white rounded-lg text-sm font-medium hover:bg-red-600 transition-colors disabled:opacity-50"
                >
                  {isDeleting ? '删除中...' : '确认删除'}
                </button>
              </div>
            </div>
          </div>
        )}

        {newShareUrl && (
          <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
            <div className="bg-white rounded-xl p-8 max-w-[500px] text-center">
              <h3 className="text-xl font-semibold text-emerald-500 mb-5">✅ 分享链接创建成功！</h3>
              <div className="flex gap-2 mb-5">
                <input
                  type="text"
                  className="flex-1 px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white"
                  value={newShareUrl}
                  readOnly
                />
                <button
                  onClick={() => { void copyToClipboard(newShareUrl); }}
                  className="px-4 py-2 bg-emerald-500 text-white rounded-lg text-sm font-medium hover:bg-emerald-600 transition-colors whitespace-nowrap"
                >
                  📋 复制
                </button>
              </div>
              <button
                onClick={() => setNewShareUrl('')}
                className="px-6 py-2.5 bg-emerald-500 text-white rounded-lg text-sm font-medium hover:bg-emerald-600 transition-colors"
              >
                关闭
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ShareManager;
