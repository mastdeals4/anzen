import { useState, useEffect, useMemo } from 'react';
import { supabase } from '../../lib/supabase';
import {
  UserPlus,
  Trash2,
  CheckCircle,
  XCircle,
  UserX,
  Lock,
  User as UserIcon,
  Pencil as Edit2,
  Shield,
  ChevronDown,
  ChevronUp,
  Search,
  RotateCcw,
  Eye,
  AlertTriangle,
} from 'lucide-react';
import { Modal } from '../Modal';
import { showToast } from '../ToastNotification';
import { showConfirm } from '../ConfirmDialog';
import { FloatingField, FLOAT_INPUT } from '../finance/FloatingField';
import { SapRow } from '../finance/SapLayout';
import {
  ALL_MODULES,
  GRANULAR_PERMISSION_DEFS,
  buildPermissionsFromRole,
  resolveEffectivePermissions,
  computeEffectiveAccessSummary,
  previewTemplateDiff,
  type ModuleId,
  type PermissionOverrideRow,
  type PermissionSource,
} from '../../utils/permissions';
import type { UserRole } from '../../lib/supabase';

interface UserProfile {
  id: string;
  username: string;
  email: string;
  full_name: string;
  role: UserRole;
  is_active: boolean;
  created_at: string;
}

interface UserPermissionRow {
  module: string;
  can_access: boolean;
}

interface UserManagementProps {
  users: UserProfile[];
  onRefresh: () => void;
}

const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'Admin',
  manager: 'Manager',
  sales: 'Sales',
  accounts: 'Accounts',
  warehouse: 'Warehouse',
  auditor_ca: 'Auditor CA',
};

const ROLE_COLORS: Record<UserRole, string> = {
  admin: 'bg-blue-100 text-blue-800 border-blue-300',
  manager: 'bg-purple-100 text-purple-800 border-purple-300',
  sales: 'bg-green-100 text-green-800 border-green-300',
  accounts: 'bg-amber-100 text-amber-800 border-amber-300',
  warehouse: 'bg-orange-100 text-orange-800 border-orange-300',
  auditor_ca: 'bg-gray-100 text-gray-700 border-gray-300',
};

export function UserManagement({ users, onRefresh }: UserManagementProps) {
  const [showAddModal, setShowAddModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [editingUser, setEditingUser] = useState<UserProfile | null>(null);
  const [passwordUser, setPasswordUser] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [expandedUser, setExpandedUser] = useState<string | null>(null);
  const [formData, setFormData] = useState({
    username: '',
    email: '',
    password: '',
    full_name: '',
    role: 'sales' as UserRole,
  });

  const handleAddUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const { data: authData, error: authError } = await supabase.auth.signUp({
        email: formData.email,
        password: formData.password,
        options: {
          data: {
            username: formData.username.toLowerCase(),
            full_name: formData.full_name,
            role: formData.role,
            email_verified: true,
          },
        },
      });

      if (authError) throw authError;
      if (!authData.user) throw new Error('Failed to create user');

      await new Promise(resolve => setTimeout(resolve, 500));

      await supabase
        .from('user_profiles')
        .update({ is_active: true })
        .eq('id', authData.user.id);

      showToast({ type: 'success', title: 'Success', message: `User ${formData.full_name} created successfully!` });
      setShowAddModal(false);
      resetForm();
      onRefresh();
    } catch (error: any) {
      showToast({ type: 'error', title: 'Error', message: error.message || 'Failed to create user.' });
    } finally {
      setLoading(false);
    }
  };

  const getFreshSession = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Not authenticated');
    const expiresAt = session.expires_at ?? 0;
    if (expiresAt && expiresAt * 1000 - Date.now() < 60_000) {
      const { data: refreshed, error } = await supabase.auth.refreshSession();
      if (error || !refreshed.session) {
        throw new Error('Your session has expired. Please log in again.');
      }
      return refreshed.session;
    }
    return session;
  };

  const handleEditUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setLoading(true);
    try {
      const session = await getFreshSession();

      const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/admin-update-user`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'apikey': import.meta.env.VITE_SUPABASE_ANON_KEY || '',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          user_id: editingUser.id,
          email: formData.email,
          username: formData.username,
          full_name: formData.full_name,
          role: formData.role,
        }),
      });

      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Failed to update user');

      showToast({ type: 'success', title: 'Success', message: `User ${formData.full_name} updated successfully!` });
      setShowEditModal(false);
      setEditingUser(null);
      resetForm();
      onRefresh();
    } catch (error: any) {
      showToast({ type: 'error', title: 'Error', message: error.message || 'Failed to update user.' });
    } finally {
      setLoading(false);
    }
  };

  const openEditModal = (user: UserProfile) => {
    setEditingUser(user);
    setFormData({ username: user.username, email: user.email, password: '', full_name: user.full_name, role: user.role });
    setShowEditModal(true);
  };

  const toggleUserStatus = async (userId: string, currentStatus: boolean) => {
    const action = currentStatus ? 'deactivate' : 'activate';
    if (!await showConfirm({
      title: 'Confirm',
      message: `Are you sure you want to ${action} this user?`,
      variant: 'warning',
      confirmLabel: action.charAt(0).toUpperCase() + action.slice(1)
    })) return;

    setLoading(true);
    try {
      await getFreshSession();

      // Execute atomic toggle via RPC with explicit server confirmation
      const { data, error } = await supabase.rpc('admin_toggle_user_status', {
        p_user_id: userId,
        p_is_active: !currentStatus,
      });

      if (error) throw error;

      const res = data as { success?: boolean; is_active?: boolean; username?: string } | null;
      if (!res || typeof res.is_active !== 'boolean') {
        throw new Error('Database did not return confirmation for the status update.');
      }

      showToast({
        type: 'success',
        title: 'Success',
        message: `User ${res.is_active ? 'activated' : 'deactivated'} successfully!`
      });
      onRefresh();
    } catch (error: any) {
      showToast({
        type: 'error',
        title: 'Error',
        message: error.message || 'Failed to update user status.'
      });
    } finally {
      setLoading(false);
    }
  };

  const deleteUser = async (userId: string, username: string) => {
    if (!await showConfirm({
      title: 'Confirm',
      message: `Are you sure you want to permanently delete user "${username}"? This cannot be undone.`,
      variant: 'danger',
      confirmLabel: 'Delete'
    })) return;

    setLoading(true);
    try {
      const session = await getFreshSession();

      // Check and execute deletion via atomic RPC first
      const { data: rpcData, error: rpcError } = await supabase.rpc('admin_delete_user', {
        p_user_id: userId,
      });

      if (!rpcError && rpcData && (rpcData as any).success) {
        showToast({ type: 'success', title: 'Success', message: `User "${username}" deleted successfully!` });
        onRefresh();
        return;
      }

      // If RPC rejected deletion due to historical records or admin protection, surface the exact reason
      if (rpcError) {
        const errorMsg = rpcError.message || '';
        if (
          errorMsg.includes('historical financial, business, or audit records') ||
          errorMsg.includes('Cannot delete user') ||
          errorMsg.includes('last active administrator') ||
          errorMsg.includes('cannot delete your own account') ||
          errorMsg.includes('Only active administrators')
        ) {
          throw new Error(errorMsg);
        }
      }

      // Fallback: invoke admin-delete-user edge function with refreshed token and apikey header
      const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/admin-delete-user`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'apikey': import.meta.env.VITE_SUPABASE_ANON_KEY || '',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ user_id: userId }),
      });

      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Failed to delete user');

      showToast({ type: 'success', title: 'Success', message: `User "${username}" deleted successfully!` });
      onRefresh();
    } catch (error: any) {
      showToast({ type: 'error', title: 'Delete Failed', message: error.message || 'Failed to delete user.' });
    } finally {
      setLoading(false);
    }
  };

  const openPasswordModal = (user: UserProfile) => {
    setPasswordUser(user);
    setNewPassword('');
    setShowPasswordModal(true);
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordUser) return;
    if (newPassword.length < 6) {
      showToast({ type: 'error', title: 'Error', message: 'Password must be at least 6 characters' });
      return;
    }
    setLoading(true);
    try {
      const session = await getFreshSession();

      const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/admin-update-password`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'apikey': import.meta.env.VITE_SUPABASE_ANON_KEY || '',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ user_id: passwordUser.id, new_password: newPassword }),
      });

      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Failed to update password');

      showToast({ type: 'success', title: 'Success', message: `Password updated for ${passwordUser.full_name}!` });
      setShowPasswordModal(false);
      setPasswordUser(null);
      setNewPassword('');
    } catch (error: any) {
      showToast({ type: 'error', title: 'Error', message: error.message || 'Failed to change password.' });
    } finally {
      setLoading(false);
    }
  };

  const resetForm = () => setFormData({ username: '', email: '', password: '', full_name: '', role: 'sales' });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-semibold flex items-center gap-2">
            <UserIcon className="w-5 h-5" />
            User Management
          </h3>
          <p className="text-sm text-gray-500 mt-0.5">Manage users and their module access permissions</p>
        </div>
        <button
          onClick={() => setShowAddModal(true)}
          className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition flex items-center gap-2 text-sm font-medium"
        >
          <UserPlus className="w-4 h-4" />
          Add User
        </button>
      </div>

      {/* User List */}
      <div className="space-y-2">
        {users.length === 0 ? (
          <div className="text-center py-12 bg-gray-50 rounded-xl border border-dashed border-gray-300">
            <UserIcon className="w-10 h-10 text-gray-300 mx-auto mb-3" />
            <p className="text-gray-500 text-sm">No users found</p>
            <button onClick={() => setShowAddModal(true)} className="mt-3 text-blue-600 hover:text-blue-700 text-sm font-medium">
              Add your first user
            </button>
          </div>
        ) : (
          users.map((user) => (
            <div key={user.id} className="bg-white rounded-xl border border-gray-200 overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-full bg-gradient-to-br from-blue-500 to-blue-700 flex items-center justify-center flex-shrink-0">
                    <span className="text-white font-bold text-sm">{user.full_name.charAt(0).toUpperCase()}</span>
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-semibold text-gray-900 text-sm">{user.full_name}</p>
                      <span className={`px-2 py-0.5 border rounded-full text-xs font-medium ${ROLE_COLORS[user.role]}`}>
                        {ROLE_LABELS[user.role]}
                      </span>
                      {!user.is_active && (
                        <span className="px-2 py-0.5 bg-red-50 border border-red-200 text-red-600 rounded-full text-xs">Inactive</span>
                      )}
                    </div>
                    <p className="text-xs text-gray-500 font-mono">@{user.username} &middot; {user.email}</p>
                  </div>
                </div>

                <div className="flex items-center gap-1 flex-shrink-0 ml-2">
                  <button
                    onClick={() => setExpandedUser(expandedUser === user.id ? null : user.id)}
                    className="p-2 text-blue-600 hover:bg-blue-50 rounded-lg transition text-xs flex items-center gap-1 font-medium"
                    title="Manage permissions"
                  >
                    <Shield className="w-4 h-4" />
                    <span className="hidden sm:inline">Permissions</span>
                    {expandedUser === user.id ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  </button>
                  <button onClick={() => openEditModal(user)} className="p-2 text-gray-500 hover:bg-gray-100 rounded-lg transition" title="Edit user">
                    <Edit2 className="w-4 h-4" />
                  </button>
                  <button onClick={() => openPasswordModal(user)} className="p-2 text-gray-500 hover:bg-gray-100 rounded-lg transition" title="Change password">
                    <Lock className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => toggleUserStatus(user.id, user.is_active)}
                    className={`p-2 rounded-lg transition ${user.is_active ? 'text-green-600 hover:bg-green-50' : 'text-red-500 hover:bg-red-50'}`}
                    title={user.is_active ? 'Deactivate' : 'Activate'}
                  >
                    {user.is_active ? <UserX className="w-4 h-4" /> : <CheckCircle className="w-4 h-4" />}
                  </button>
                  <button onClick={() => deleteUser(user.id, user.username)} className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition" title="Delete user">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Inline permissions panel */}
              {expandedUser === user.id && (
                <InlinePermissionsPanel user={user} onClose={() => setExpandedUser(null)} onSaved={onRefresh} />
              )}
            </div>
          ))
        )}
      </div>

      {/* Add User Modal */}
      <Modal isOpen={showAddModal} onClose={() => { setShowAddModal(false); resetForm(); }} title="New User">
        <form onSubmit={handleAddUser} className="space-y-4">
          <SapRow>
            <FloatingField label="Full Name" span={12} required filled={formData.full_name.trim() !== ''}>
              <input name="full_name" aria-label="John Doe" type="text" value={formData.full_name} onChange={(e) => setFormData({ ...formData, full_name: e.target.value })}
                className={FLOAT_INPUT} placeholder="John Doe" required />
            </FloatingField>
          </SapRow>
          <SapRow>
            <FloatingField label="Username" span={6} required filled={formData.username.trim() !== ''} hint="Lowercase letters and numbers only. Used for login.">
              <input name="username" aria-label="johndoe" type="text" value={formData.username} onChange={(e) => setFormData({ ...formData, username: e.target.value.toLowerCase().replace(/[^a-z0-9]/g, '') })}
                className={`${FLOAT_INPUT} font-mono`} placeholder="johndoe" pattern="[a-z0-9]+" required />
            </FloatingField>
            <FloatingField label="Email" span={6} required filled={formData.email.trim() !== ''}>
              <input name="email" aria-label="user@company.com" type="email" value={formData.email} onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                className={FLOAT_INPUT} placeholder="user@company.com" required />
            </FloatingField>
          </SapRow>
          <SapRow>
            <FloatingField label="Password" span={6} required filled={formData.password !== ''}>
              <input name="password" aria-label="Minimum 6 characters" type="password" value={formData.password} onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                className={FLOAT_INPUT} placeholder="Minimum 6 characters" minLength={6} required />
            </FloatingField>
            <FloatingField label="Role" span={6} required filled={Boolean(formData.role)} hint="Sets default module permissions. You can customize them after creating the user.">
              <select name="role" aria-label="Role" value={formData.role} onChange={(e) => setFormData({ ...formData, role: e.target.value as UserRole })}
                className={FLOAT_INPUT} required>
                <option value="sales">Sales</option>
                <option value="manager">Manager</option>
                <option value="accounts">Accounts</option>
                <option value="warehouse">Warehouse</option>
                <option value="auditor_ca">Auditor CA</option>
                <option value="admin">Admin</option>
              </select>
            </FloatingField>
          </SapRow>
          <div className="flex justify-end gap-3 pt-3 border-t">
            <button type="button" onClick={() => { setShowAddModal(false); resetForm(); }} className="px-4 py-2 text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200 transition text-sm" disabled={loading}>Cancel</button>
            <button type="submit" className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition flex items-center gap-2 text-sm disabled:opacity-50" disabled={loading}>
              {loading ? <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Creating...</> : <><UserPlus className="w-4 h-4" />Create User</>}
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit User Modal */}
      <Modal isOpen={showEditModal} onClose={() => { setShowEditModal(false); setEditingUser(null); resetForm(); }} title="Edit User">
        <form onSubmit={handleEditUser} className="space-y-4">
          <SapRow>
            <FloatingField label="Full Name" span={12} required filled={formData.full_name.trim() !== ''}>
              <input name="full_name" aria-label="Full Name" type="text" value={formData.full_name} onChange={(e) => setFormData({ ...formData, full_name: e.target.value })}
                className={FLOAT_INPUT} required />
            </FloatingField>
          </SapRow>
          <SapRow>
            <FloatingField label="Username" span={6} required filled={formData.username.trim() !== ''}>
              <input name="username" aria-label="Username" type="text" value={formData.username} onChange={(e) => setFormData({ ...formData, username: e.target.value.toLowerCase().replace(/[^a-z0-9]/g, '') })}
                className={`${FLOAT_INPUT} font-mono`} pattern="[a-z0-9]+" required />
            </FloatingField>
            <FloatingField label="Email" span={6} required filled={formData.email.trim() !== ''}>
              <input name="email" aria-label="Email" type="email" value={formData.email} onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                className={FLOAT_INPUT} required />
            </FloatingField>
          </SapRow>
          <SapRow>
            <FloatingField label="Role" span={12} required filled={Boolean(formData.role)}>
              <select name="role" aria-label="Role" value={formData.role} onChange={(e) => setFormData({ ...formData, role: e.target.value as UserRole })}
                className={FLOAT_INPUT} required>
                <option value="sales">Sales</option>
                <option value="manager">Manager</option>
                <option value="accounts">Accounts</option>
                <option value="warehouse">Warehouse</option>
                <option value="auditor_ca">Auditor CA</option>
                <option value="admin">Admin</option>
              </select>
            </FloatingField>
          </SapRow>
          <div className="flex justify-end gap-3 pt-3 border-t">
            <button type="button" onClick={() => { setShowEditModal(false); setEditingUser(null); resetForm(); }} className="px-4 py-2 text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200 transition text-sm" disabled={loading}>Cancel</button>
            <button type="submit" className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition flex items-center gap-2 text-sm disabled:opacity-50" disabled={loading}>
              {loading ? <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Saving...</> : <><Edit2 className="w-4 h-4" />Save Changes</>}
            </button>
          </div>
        </form>
      </Modal>

      {/* Change Password Modal */}
      <Modal isOpen={showPasswordModal} onClose={() => { setShowPasswordModal(false); setPasswordUser(null); setNewPassword(''); }} title="Change Password">
        <form onSubmit={handleChangePassword} className="space-y-4">
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm text-amber-800">
            Changing password for <strong>{passwordUser?.full_name}</strong> (@{passwordUser?.username})
          </div>
          <SapRow>
            <FloatingField label="New Password" span={12} required filled={newPassword !== ''}>
              <input name="password" aria-label="Minimum 6 characters" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)}
                className={FLOAT_INPUT}
                placeholder="Minimum 6 characters" minLength={6} required autoFocus />
            </FloatingField>
          </SapRow>
          <div className="flex justify-end gap-3 pt-3 border-t">
            <button type="button" onClick={() => { setShowPasswordModal(false); setPasswordUser(null); setNewPassword(''); }} className="px-4 py-2 text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200 transition text-sm" disabled={loading}>Cancel</button>
            <button type="submit" className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition flex items-center gap-2 text-sm disabled:opacity-50" disabled={loading}>
              {loading ? <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Updating...</> : <><Lock className="w-4 h-4" />Update Password</>}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

interface InlinePermissionsPanelProps {
  user: UserProfile;
  onClose: () => void;
  onSaved: () => void;
}

const SOURCE_BADGE: Record<PermissionSource, { label: string; cls: string }> = {
  admin: { label: 'Admin Full', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  inherited: { label: 'Inherited', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  custom_allow: { label: 'Custom Allow', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  custom_deny: { label: 'Custom Deny', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  not_granted: { label: 'Restricted', cls: 'bg-gray-100 text-gray-500 border-gray-200' },
};

const SUMMARY_TONE_CLS: Record<'full' | 'partial' | 'readonly' | 'restricted' | 'none', string> = {
  full: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  partial: 'bg-amber-50 text-amber-800 border-amber-200',
  readonly: 'bg-sky-50 text-sky-800 border-sky-200',
  restricted: 'bg-rose-50 text-rose-700 border-rose-200',
  none: 'bg-gray-100 text-gray-600 border-gray-200',
};

function InlinePermissionsPanel({ user, onClose, onSaved }: InlinePermissionsPanelProps) {
  const [legacyRows, setLegacyRows] = useState<UserPermissionRow[] | null>(null);
  const [overrides, setOverrides] = useState<PermissionOverrideRow[]>([]);
  const [overridesTableAvailable, setOverridesTableAvailable] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showAdvancedModules, setShowAdvancedModules] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'granted' | 'restricted' | 'custom'>('all');
  const [activeTab, setActiveTab] = useState<'modules' | 'finance' | 'actions' | 'sensitive' | 'audit'>('modules');
  const [pendingTemplate, setPendingTemplate] = useState<UserRole | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      const [modRes, ovRes] = await Promise.all([
        supabase.from('user_permissions').select('module, can_access').eq('user_id', user.id),
        supabase.from('user_permission_overrides').select('permission_key, effect').eq('user_id', user.id),
      ]);
      if (!active) return;
      setLegacyRows((modRes.data ?? []) as UserPermissionRow[]);
      if (ovRes.error) {
        setOverridesTableAvailable(false);
        setOverrides([]);
      } else {
        setOverridesTableAvailable(true);
        setOverrides((ovRes.data ?? []) as PermissionOverrideRow[]);
      }
    })();
    return () => {
      active = false;
    };
  }, [user.id, user.role]);

  const effective = useMemo(() => {
    if (legacyRows === null) return null;
    return resolveEffectivePermissions({
      role: user.role,
      isActive: user.is_active,
      legacyModules: legacyRows,
      overrides,
    });
  }, [legacyRows, overrides, user.role, user.is_active]);

  const summaryPills = useMemo(
    () => (effective ? computeEffectiveAccessSummary(effective) : []),
    [effective]
  );

  const templateDiff = useMemo(() => {
    if (!effective || !pendingTemplate) return null;
    return previewTemplateDiff(effective, pendingTemplate);
  }, [effective, pendingTemplate]);

  const roleBaseline = useMemo(
    () =>
      resolveEffectivePermissions({
        role: user.role,
        isActive: true,
        legacyModules: null,
        overrides: null,
      }),
    [user.role]
  );

  const toggleModulePermission = (modId: ModuleId, nextAllowed: boolean) => {
    if (user.role === 'admin') return;
    const base = buildPermissionsFromRole(user.role);
    const map = new Map<string, boolean>(ALL_MODULES.map((m) => [m.id, base[m.id] ?? false]));
    for (const row of legacyRows ?? []) map.set(row.module, row.can_access);
    map.set(modId, nextAllowed);
    const nextLegacyRows = ALL_MODULES.map((m) => ({ module: m.id, can_access: map.get(m.id) ?? false }));
    setLegacyRows(nextLegacyRows);

    const key = `module.${modId}`;
    setOverrides((prev) => {
      let next = prev.filter((o) => o.permission_key !== key);
      const withoutOverride = resolveEffectivePermissions({
        role: user.role,
        isActive: true,
        legacyModules: nextLegacyRows,
        overrides: next,
      });
      if ((withoutOverride.get(key)?.allowed ?? false) !== nextAllowed) {
        next = [...next, { permission_key: key, effect: nextAllowed ? 'allow' : 'deny' }];
      }
      // Keep finance.tax aligned when toggling module.tax-compliance for non-full-Finance users
      if (modId === 'tax-compliance' && !map.get('finance')) {
        next = next.filter((o) => o.permission_key !== 'finance.tax');
        const taxBase = resolveEffectivePermissions({
          role: user.role,
          isActive: true,
          legacyModules: nextLegacyRows,
          overrides: next,
        });
        if ((taxBase.get('finance.tax')?.allowed ?? false) !== nextAllowed) {
          next = [...next, { permission_key: 'finance.tax', effect: nextAllowed ? 'allow' : 'deny' }];
        }
      }
      return next;
    });
  };

  const toggleGranularPermission = (key: string, nextAllowed: boolean) => {
    if (user.role === 'admin') return;
    let nextLegacyRows = legacyRows;
    // Keep user_permissions.tax-compliance aligned when granting/revoking finance.tax
    // so database RLS on faktur_pajak / faktur_pajak_files matches the UI override.
    if (key === 'finance.tax' && !(effective?.get('module.finance')?.allowed ?? false)) {
      const base = buildPermissionsFromRole(user.role);
      const map = new Map<string, boolean>(ALL_MODULES.map((m) => [m.id, base[m.id] ?? false]));
      for (const row of legacyRows ?? []) map.set(row.module, row.can_access);
      map.set('tax-compliance', nextAllowed);
      nextLegacyRows = ALL_MODULES.map((m) => ({ module: m.id, can_access: map.get(m.id) ?? false }));
      setLegacyRows(nextLegacyRows);
    }

    setOverrides((prev) => {
      let next = prev.filter((o) => o.permission_key !== key);
      const withoutOverride = resolveEffectivePermissions({
        role: user.role,
        isActive: true,
        legacyModules: nextLegacyRows,
        overrides: next,
      });
      if ((withoutOverride.get(key)?.allowed ?? false) !== nextAllowed) {
        next = [...next, { permission_key: key, effect: nextAllowed ? 'allow' : 'deny' }];
      }
      if (key === 'finance.tax' && !(effective?.get('module.finance')?.allowed ?? false)) {
        next = next.filter((o) => o.permission_key !== 'module.tax-compliance');
        const modBase = resolveEffectivePermissions({
          role: user.role,
          isActive: true,
          legacyModules: nextLegacyRows,
          overrides: next,
        });
        if ((modBase.get('module.tax-compliance')?.allowed ?? false) !== nextAllowed) {
          next = [...next, { permission_key: 'module.tax-compliance', effect: nextAllowed ? 'allow' : 'deny' }];
        }
      }
      return next;
    });
  };

  const resetGranularPermission = (key: string) => {
    setOverrides((prev) => prev.filter((o) => o.permission_key !== key));
  };

  const applyTemplate = (templateRole: UserRole) => {
    const baseMods = buildPermissionsFromRole(templateRole);
    setLegacyRows(ALL_MODULES.map((m) => ({ module: m.id, can_access: baseMods[m.id] ?? false })));

    const targetEffective = resolveEffectivePermissions({
      role: templateRole,
      isActive: true,
      legacyModules: null,
      overrides: null,
    });
    const nextOverrides: PermissionOverrideRow[] = [];
    for (const def of GRANULAR_PERMISSION_DEFS) {
      const targetAllowed = targetEffective.get(def.key)?.allowed ?? false;
      const ownBaseAllowed = roleBaseline.get(def.key)?.allowed ?? false;
      if (targetAllowed !== ownBaseAllowed) {
        nextOverrides.push({
          permission_key: def.key,
          effect: targetAllowed ? 'allow' : 'deny',
        });
      }
    }
    setOverrides(nextOverrides);
    setPendingTemplate(null);
    showToast({
      type: 'info',
      title: 'Template Applied (Unsaved)',
      message: `Applied ${ROLE_LABELS[templateRole]} defaults to ${user.full_name}. Click Save Permissions to persist.`,
    });
  };

  const resetAllToRoleDefault = () => {
    const baseMods = buildPermissionsFromRole(user.role);
    setLegacyRows(ALL_MODULES.map((m) => ({ module: m.id, can_access: baseMods[m.id] ?? false })));
    setOverrides([]);
  };

  const handleSave = async () => {
    if (!effective) return;
    setSaving(true);
    try {
      const modRows = ALL_MODULES.map((mod) => ({
        user_id: user.id,
        module: mod.id,
        can_access: effective.get(`module.${mod.id}`)?.allowed ?? false,
      }));

      const { error: modErr } = await supabase
        .from('user_permissions')
        .upsert(modRows, { onConflict: 'user_id,module' });
      if (modErr) throw modErr;

      if (overridesTableAvailable) {
        const { error: delErr } = await supabase
          .from('user_permission_overrides')
          .delete()
          .eq('user_id', user.id);
        if (delErr) throw delErr;

        if (overrides.length > 0) {
          const ovRows = overrides.map((ov) => ({
            user_id: user.id,
            permission_key: ov.permission_key,
            effect: ov.effect,
          }));
          const { error: insErr } = await supabase
            .from('user_permission_overrides')
            .insert(ovRows);
          if (insErr) throw insErr;
        }
      }

      showToast({
        type: 'success',
        title: 'Permissions Saved',
        message: `Updated module, action, and sensitive permissions for ${user.full_name}`,
      });
      onClose();
      onSaved();
    } catch (error: any) {
      showToast({ type: 'error', title: 'Error', message: error.message || 'Failed to save permissions.' });
    } finally {
      setSaving(false);
    }
  };

  if (!effective) {
    return (
      <div className="border-t border-gray-100 px-4 py-6 bg-gray-50 flex items-center justify-center">
        <div className="w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchesFilter = (key: string, label: string, group?: string) => {
    const entry = effective.get(key);
    const allowed = entry?.allowed ?? false;
    const source = entry?.source ?? 'not_granted';
    if (statusFilter === 'granted' && !allowed) return false;
    if (statusFilter === 'restricted' && allowed) return false;
    if (statusFilter === 'custom' && source !== 'custom_allow' && source !== 'custom_deny') return false;
    if (!normalizedQuery) return true;
    return (
      label.toLowerCase().includes(normalizedQuery) ||
      key.toLowerCase().includes(normalizedQuery) ||
      (group && group.toLowerCase().includes(normalizedQuery))
    );
  };

  const financeDefs = GRANULAR_PERMISSION_DEFS.filter(
    (d) => (d.group === 'Finance Pages' || d.group === 'Finance Masters') && matchesFilter(d.key, d.label, d.group)
  );
  const actionDefs = GRANULAR_PERMISSION_DEFS.filter(
    (d) => d.category === 'action' && matchesFilter(d.key, d.label, d.group)
  );
  const sensitiveDefs = GRANULAR_PERMISSION_DEFS.filter(
    (d) => d.category === 'sensitive' && matchesFilter(d.key, d.label, d.group)
  );

  const groupDefs = (defs: typeof GRANULAR_PERMISSION_DEFS) => {
    const map = new Map<string, typeof GRANULAR_PERMISSION_DEFS>();
    for (const d of defs) {
      const arr = map.get(d.group) ?? [];
      arr.push(d);
      map.set(d.group, arr);
    }
    return Array.from(map.entries());
  };

  const renderGranularCard = (def: (typeof GRANULAR_PERMISSION_DEFS)[number]) => {
    const entry = effective.get(def.key);
    const allowed = entry?.allowed ?? false;
    const source = entry?.source ?? 'not_granted';
    const badge = SOURCE_BADGE[source];
    const isCustom = source === 'custom_allow' || source === 'custom_deny';
    return (
      <div
        key={def.key}
        className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border transition-colors ${
          allowed ? 'bg-white border-emerald-200' : 'bg-white border-gray-200'
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className={`text-xs font-medium ${allowed ? 'text-gray-800' : 'text-gray-500'}`}>
              {def.label}
            </span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded border font-medium ${badge.cls}`}>
              {badge.label}
            </span>
          </div>
          {def.description && <p className="text-[11px] text-gray-400 mt-0.5 truncate">{def.description}</p>}
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {isCustom && user.role !== 'admin' && (
            <button
              type="button"
              onClick={() => resetGranularPermission(def.key)}
              title="Reset to role default"
              className="p-1 text-gray-400 hover:text-gray-700 rounded hover:bg-gray-100"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          )}
          <label className="relative inline-flex items-center cursor-pointer">
            <input
              type="checkbox"
              aria-label={def.label}
              disabled={user.role === 'admin'}
              checked={allowed}
              onChange={(e) => toggleGranularPermission(def.key, e.target.checked)}
              className="sr-only peer"
            />
            <div className="w-8 h-4.5 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:bg-emerald-500 after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-3.5 after:w-3.5 after:transition-all peer-checked:after:translate-x-3.5 peer-disabled:opacity-50" />
          </label>
        </div>
      </div>
    );
  };

  return (
    <div className="border-t border-gray-200 bg-gray-50/80 px-4 py-4 space-y-4">
      {/* Header + Quick Templates */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-blue-600" />
            <span className="text-sm font-semibold text-gray-900">
              Individual Permission Workspace — {user.full_name}
            </span>
            <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${ROLE_COLORS[user.role]}`}>
              {ROLE_LABELS[user.role]}
            </span>
            {!user.is_active && (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-rose-100 text-rose-700 border border-rose-200">
                Inactive (Blocked)
              </span>
            )}
          </div>
          <p className="text-xs text-gray-500 mt-0.5">
            Controls Module & Page Access, Action Permissions, and Sensitive Business Information independently.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-gray-500 mr-1">Apply Template:</span>
          {(['admin', 'manager', 'sales', 'accounts', 'warehouse', 'auditor_ca'] as UserRole[]).map((r) => (
            <button
              key={r}
              type="button"
              disabled={user.role === 'admin'}
              onClick={() => setPendingTemplate(r)}
              className="text-[11px] px-2 py-1 rounded border border-gray-200 bg-white text-gray-700 hover:bg-blue-50 hover:border-blue-300 transition disabled:opacity-40"
            >
              {ROLE_LABELS[r]}
            </button>
          ))}
          <button
            type="button"
            disabled={user.role === 'admin'}
            onClick={resetAllToRoleDefault}
            className="text-[11px] px-2 py-1 rounded border border-gray-200 bg-white text-gray-600 hover:bg-gray-100 flex items-center gap-1 disabled:opacity-40"
          >
            <RotateCcw className="w-3 h-3" />
            Reset
          </button>
        </div>
      </div>

      {!overridesTableAvailable && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 text-amber-600" />
          <span>
            Database table <code>user_permission_overrides</code> is not yet applied. Module permissions save normally; apply the unified permissions migration to persist granular tab, action, and sensitive overrides.
          </span>
        </div>
      )}

      {user.role === 'admin' && (
        <div className="px-3 py-2 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-800">
          Users with the <strong>Admin</strong> role always have full unrestricted access across all modules, actions, and sensitive data.
        </div>
      )}

      {/* Template Preview Confirmation */}
      {pendingTemplate && templateDiff && (
        <div className="p-3 rounded-lg bg-indigo-50 border border-indigo-200 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-indigo-900">
              Preview Template: {ROLE_LABELS[pendingTemplate]} ({templateDiff.length} permission change{templateDiff.length === 1 ? '' : 's'})
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPendingTemplate(null)}
                className="text-xs px-2.5 py-1 rounded bg-white border border-indigo-200 text-indigo-700 hover:bg-indigo-100"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => applyTemplate(pendingTemplate)}
                className="text-xs px-2.5 py-1 rounded bg-indigo-600 text-white hover:bg-indigo-700"
              >
                Confirm Apply Template
              </button>
            </div>
          </div>
          {templateDiff.length > 0 && (
            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
              {templateDiff.slice(0, 16).map((d) => (
                <span
                  key={d.key}
                  className={`text-[10px] px-1.5 py-0.5 rounded border ${
                    d.to ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-rose-50 text-rose-700 border-rose-200'
                  }`}
                >
                  {d.to ? '+ ' : '− '}
                  {d.key}
                </span>
              ))}
              {templateDiff.length > 16 && (
                <span className="text-[10px] text-indigo-700">+{templateDiff.length - 16} more</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Effective Access Summary Pills */}
      <div className="flex flex-wrap gap-2">
        {summaryPills.map((pill) => (
          <button
            key={pill.group}
            type="button"
            onClick={() => {
              if (pill.group.includes('Finance')) setActiveTab('finance');
              else if (pill.group.includes('BM') || pill.group.includes('Purchase Price') || pill.group.includes('Internal Pricing')) {
                setActiveTab('sensitive');
              } else {
                setActiveTab('actions');
              }
            }}
            className={`text-left px-2.5 py-1.5 rounded-lg border text-[11px] transition hover:opacity-90 ${SUMMARY_TONE_CLS[pill.tone]}`}
          >
            <div className="font-semibold">{pill.group}</div>
            <div className="opacity-90 truncate max-w-[220px]">{pill.summary}</div>
          </button>
        ))}
      </div>

      {/* Tabs + Search / Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 pb-2">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['modules', 'Modules'],
              ['finance', 'Finance Pages & Masters'],
              ['actions', 'Actions'],
              ['sensitive', 'Sensitive Data'],
              ['audit', 'Audit Matrix'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                activeTab === id
                  ? 'bg-blue-600 text-white'
                  : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-100'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search permissions..."
              className="pl-7 pr-2.5 py-1 text-xs bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          <select
            aria-label="Filter permissions by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as any)}
            className="text-xs bg-white border border-gray-200 rounded-lg px-2 py-1"
          >
            <option value="all">All Statuses</option>
            <option value="granted">Granted Only</option>
            <option value="restricted">Restricted Only</option>
            <option value="custom">Custom Overrides</option>
          </select>
        </div>
      </div>

      {/* Tab Content */}
      {activeTab === 'modules' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-600">Top-Level ERP Modules</span>
            <label className="text-[11px] flex items-center gap-1.5 text-gray-600 cursor-pointer">
              <input
                type="checkbox"
                checked={showAdvancedModules}
                onChange={(e) => setShowAdvancedModules(e.target.checked)}
                className="rounded border-gray-300 text-blue-600"
              />
              Show advanced pricing modules
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {ALL_MODULES.filter((mod) => !('advanced' in mod) || !mod.advanced || showAdvancedModules)
              .filter((mod) => matchesFilter(`module.${mod.id}`, mod.label, 'Modules'))
              .map((mod) => {
                const entry = effective.get(`module.${mod.id}`);
                const allowed = entry?.allowed ?? false;
                const badge = SOURCE_BADGE[entry?.source ?? 'not_granted'];
                return (
                  <label
                    key={mod.id}
                    className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${
                      allowed ? 'bg-white border-emerald-300 text-gray-800' : 'bg-white border-gray-200 text-gray-400'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        disabled={user.role === 'admin'}
                        checked={allowed}
                        onChange={(e) => toggleModulePermission(mod.id, e.target.checked)}
                        className="rounded border-gray-300 text-emerald-600 focus:ring-emerald-500"
                      />
                      <span className="text-xs font-medium truncate">{mod.label}</span>
                    </div>
                    <span className={`text-[10px] px-1.5 py-0.5 rounded border flex-shrink-0 ${badge.cls}`}>
                      {badge.label}
                    </span>
                  </label>
                );
              })}
          </div>
        </div>
      )}

      {activeTab === 'finance' && (
        <div className="space-y-4">
          {groupDefs(financeDefs).map(([group, defs]) => (
            <div key={group} className="space-y-2">
              <h4 className="text-xs font-semibold text-gray-700 uppercase tracking-wide">{group}</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {defs.map(renderGranularCard)}
              </div>
            </div>
          ))}
        </div>
      )}

      {activeTab === 'actions' && (
        <div className="space-y-4">
          {groupDefs(actionDefs).map(([group, defs]) => (
            <div key={group} className="space-y-2">
              <h4 className="text-xs font-semibold text-gray-700 uppercase tracking-wide">{group}</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {defs.map(renderGranularCard)}
              </div>
            </div>
          ))}
        </div>
      )}

      {activeTab === 'sensitive' && (
        <div className="space-y-4">
          {groupDefs(sensitiveDefs).map(([group, defs]) => (
            <div key={group} className="space-y-2">
              <h4 className="text-xs font-semibold text-gray-700 uppercase tracking-wide flex items-center gap-1.5">
                <Eye className="w-3.5 h-3.5 text-amber-600" />
                {group}
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {defs.map(renderGranularCard)}
              </div>
            </div>
          ))}
        </div>
      )}

      {activeTab === 'audit' && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden max-h-80 overflow-y-auto">
          <table className="w-full text-xs">
            <thead className="bg-gray-50 border-b border-gray-200 sticky top-0">
              <tr>
                <th className="text-left px-3 py-2 font-semibold text-gray-600">Permission</th>
                <th className="text-left px-3 py-2 font-semibold text-gray-600">Key</th>
                <th className="text-left px-3 py-2 font-semibold text-gray-600">Effective</th>
                <th className="text-left px-3 py-2 font-semibold text-gray-600">Source</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {Array.from(effective.entries())
                .filter(([key]) => matchesFilter(key, key))
                .map(([key, entry]) => {
                  const badge = SOURCE_BADGE[entry.source];
                  const def = GRANULAR_PERMISSION_DEFS.find((d) => d.key === key);
                  const mod = key.startsWith('module.') ? ALL_MODULES.find((m) => `module.${m.id}` === key) : undefined;
                  return (
                    <tr key={key} className="hover:bg-gray-50">
                      <td className="px-3 py-1.5 font-medium text-gray-800">{def?.label ?? mod?.label ?? key}</td>
                      <td className="px-3 py-1.5 font-mono text-[11px] text-gray-500">{key}</td>
                      <td className="px-3 py-1.5">
                        <span className={entry.allowed ? 'text-emerald-700 font-semibold' : 'text-rose-600'}>
                          {entry.allowed ? 'Allowed' : 'Denied'}
                        </span>
                      </td>
                      <td className="px-3 py-1.5">
                        <span className={`text-[10px] px-1.5 py-0.5 rounded border ${badge.cls}`}>{badge.label}</span>
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      )}

      {/* Footer Actions */}
      <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-200">
        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-100 transition text-xs"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="px-4 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
        >
          {saving ? (
            <>
              <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
              Saving...
            </>
          ) : (
            <>
              <Shield className="w-3 h-3" />
              Save Permissions
            </>
          )}
        </button>
      </div>
    </div>
  );
}
