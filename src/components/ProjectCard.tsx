import { useState } from "react";
import { ExternalLink, Github, FolderPlus, FilePlus, SquareTerminal, Cloud, GripVertical, Settings, Save, X, Trash2, Plus, Globe, Link, Code2, Clock, Pause, Pencil, Info, Play } from "lucide-react";
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '@/app/store/workspaceStore';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { ProjectAlias, PROJECTS_CHANGED, aliasKind, aliasTarget, baseName, openAlias } from '@/lib/aliases';
import AliasIcon from './AliasIcon';
import { useTimeStore, entryDurationMs, formatMinutes, useNow } from "@/app/store/timeStore";
import { isMainWindow } from "@/lib/appWindow";
import { DateTimeFlipField } from './DateTimeFlip';
import { flashClick } from '@/lib/clickFlash';

interface ProjectCardProps {
  name: string;
  project_type: string;
  description?: string;
  status?: string;
  port?: number;
  path: string;
  dev_command?: string;
  install_path?: string;
  executable_path?: string;
  aliases?: ProjectAlias[];
  links?: {
    github?: string;
    vercel?: string;
    aws?: string;
    other?: string[];
  };
  isDragging?: boolean;
  dragHandleProps?: any;
  onUpdate?: () => void;
  accentColor?: string;
}

export default function ProjectCard({ name, project_type, description, port, path, dev_command, install_path, executable_path, aliases = [], links, isDragging, dragHandleProps, onUpdate, accentColor = "#3b82f6" }: ProjectCardProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // The form starts from the saved settings, and goes back to them when the
  // user cancels — otherwise a cancelled edit lingered and was written by the
  // next save (now also the description pencil's).
  const savedForm = () => ({
    name,
    project_type: project_type || "",
    path: path || "",
    description: description || "",
    port: port?.toString() || "",
    dev_command: dev_command || "",
    install_path: install_path || "",
    executable_path: executable_path || "",
    aliases: aliases as ProjectAlias[],
    github: links?.github || "",
    vercel: links?.vercel || "",
    aws: links?.aws || "",
    other_links: (links?.other || []) as string[],
  });
  const closeSettings = () => {
    setFormData(savedForm());
    setIsEditing(false);
  };
  const [formData, setFormData] = useState(savedForm);

  const [activeTab, setActiveTab] = useState<'info' | 'ai' | 'links'>('info');


  const resolvePath = (target: string) => {
    if (!target) return target;
    // Check if absolute (Windows style C:\ or Unix style /)
    if (target.includes(':') || target.startsWith('/') || target.startsWith('\\\\')) {
      return target;
    }
    // Otherwise join with project path and normalize slashes for Windows
    return `${path}/${target}`.replace(/\//g, '\\');
  };

  // Go to this project's workspace: switch to it when it is already open,
  // otherwise open one on the project's dashboard tab (its conversations,
  // new / resume) — the workspace's home page.
  const handleWorkOn = () => {
    const store = useWorkspaceStore.getState();
    const existing = store.workspaces.find((w) => w.metadata?.projectPath === path);
    if (existing) {
      store.setActiveWorkspace(existing.id);
      store.setActiveView('workspaces');
      return;
    }
    const tabId = crypto.randomUUID();
    const paneId = crypto.randomUUID();
    store.addWorkspace({
      id: crypto.randomUUID(),
      name,
      layout: { id: paneId, type: 'pane', tabIds: [tabId], activeTabId: tabId },
      allTabs: { [tabId]: { id: tabId, type: 'ai-dashboard', title: 'Workspace', cwd: path } },
      metadata: { projectPath: path, defaultPort: port },
    });
    store.setActiveView('workspaces');
  };

  const handleOpenAlias = async (alias: ProjectAlias) => {
    try {
      await openAlias(alias, path);
    } catch (err) {
      console.error('Failed to open alias:', err);
    }
  };

  // A command alias starts empty: the user types its name and command.
  const addCommandAlias = () =>
    setFormData((prev) => ({
      ...prev,
      aliases: [...prev.aliases, { id: crypto.randomUUID(), name: '', path: '', is_dir: false, command: '' }],
    }));

  // Pick a folder or a file and add it as an alias named after it; the name
  // can then be changed freely without touching the original.
  const addAlias = async (isDir: boolean) => {
    try {
      const picked = await openDialog({ directory: isDir, multiple: false, defaultPath: path || undefined });
      if (typeof picked !== 'string' || !picked) return;
      setFormData((prev) => ({
        ...prev,
        aliases: [...prev.aliases, { id: crypto.randomUUID(), name: baseName(picked), path: picked, is_dir: isDir }],
      }));
    } catch (err) {
      console.error('Alias picker failed:', err);
    }
  };

  const handleOpenVSCode = async () => {
    try {
      await invoke('open_in_vscode', { path });
    } catch (err) {
      console.error('Failed to open VS Code:', err);
      alert(String(err));
    }
  };

  const handleOpenPath = async (targetPath: string) => {
    try {
      await invoke('open_path', { path: resolvePath(targetPath) });
    } catch (err) {
      console.error('Failed to open path:', err);
    }
  };

  // `overrides` lets a single field be saved on its own (the description
  // pencil) with everything else as it stands.
  const handleSave = async (overrides: Partial<typeof formData> = {}) => {
    const data = { ...formData, ...overrides };
    try {
      const updatedConfig = {
        name: data.name,
        path: data.path || null,
        description: data.description,
        type: data.project_type || null,
        dev: {
          port: data.port ? parseInt(data.port) : null,
          command: data.dev_command || null
        },
        install_path: data.install_path || null,
        executable_path: data.executable_path || null,
        // An emptied name falls back to the target's own name.
        // Empty rows are dropped; an emptied name falls back to the command
        // or to the target's own name.
        aliases: data.aliases
          .filter((a) => (aliasKind(a) === 'command' ? (a.command || '').trim() : a.path))
          .map((a) => {
            const command = aliasKind(a) === 'command' ? (a.command || '').trim() : null;
            return { ...a, command, name: a.name.trim() || command || baseName(a.path) };
          }),
        links: {
          github: data.github || null,
          vercel: data.vercel || null,
          aws: data.aws || null,
          other: data.other_links.length > 0 ? data.other_links.filter(link => link) : null
        }
      };
      
      // Remove the flat link fields used for the form
      delete (updatedConfig as any).github;
      delete (updatedConfig as any).vercel;
      delete (updatedConfig as any).aws;
      delete (updatedConfig as any).other_links;

      await invoke('save_project_config', { 
        path, 
        configJson: JSON.stringify(updatedConfig) 
      });
      
      setIsEditing(false);
      window.dispatchEvent(new Event(PROJECTS_CHANGED));
      if (onUpdate) onUpdate();
    } catch (err) {
      console.error('Failed to save config:', err);
      alert('Failed to save configuration: ' + err);
    }
  };

  // The description is edited in place with the pencil, not through the
  // settings form.
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const saveDescription = async () => {
    const value = descriptionDraft.trim();
    setFormData((prev) => ({ ...prev, description: value }));
    setEditingDescription(false);
    await handleSave({ description: value });
  };

  const handleRemove = async () => {
    setConfirmRemove(false);
    try {
      await invoke('remove_project', { path });
      setIsEditing(false);
      if (onUpdate) onUpdate();
    } catch (err) {
      console.error('Failed to remove project:', err);
      alert('Failed to remove project: ' + err);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const { name, value, type } = e.target;
    if (type === 'checkbox') {
      const checked = (e.target as HTMLInputElement).checked;
      setFormData(prev => ({ ...prev, [name]: checked }));
    } else {
      setFormData(prev => ({ ...prev, [name]: value }));
    }
  };

  const handleOpenLink = async (url?: string) => {
    if (url) {
      try {
        await invoke('open_url', { url });
      } catch (err) {
        console.error('Failed to open link:', err);
      }
    }
  };

  return (
    <div
      className={`relative group bg-surface border border-line rounded-[10px] p-6 transition-all duration-300 flex flex-col h-full hover:-translate-y-[3px] ${isDragging ? 'opacity-50' : ''}`}
      style={{
        boxShadow: isDragging
          ? `0 0 40px -10px ${accentColor}66`
          : 'inset 0 1px 0 rgba(255,255,255,0.05), 0 8px 24px -16px rgba(0,0,0,0.9)',
      } as any}
    >
      <div
        className="absolute inset-0 rounded-[10px] opacity-0 group-hover:opacity-100 transition-opacity duration-300 pointer-events-none"
        style={{
          boxShadow: `inset 0 0 0 1px ${accentColor}55, 0 20px 40px -24px ${accentColor}55`
        }}
      />
      <div className="flex items-start justify-between mb-4">
        <div className="flex-1">
          <div className="flex items-center gap-2 mb-1">
            {isEditing ? (
              <>
                <input
                  name="name"
                  value={formData.name}
                  onChange={handleInputChange}
                  className="bg-white/5 border border-white/10 rounded px-2 py-1 text-xl font-semibold text-white w-full focus:outline-none focus:border-brand-light/40"
                />
                <InfoTip text={HELP.name} />
              </>
            ) : (
            <h3 className="text-xl font-semibold transition-colors" style={{ color: accentColor }}>{name}</h3>
            )}
            
            <Tooltip text={isEditing ? "Close settings" : "Project Settings"}>
              <button
                onClick={() => {
                  if (isEditing) return closeSettings();
                  setFormData(savedForm());
                  setIsEditing(true);
                }}
                className={`p-1 px-2 transition-colors rounded hover:bg-white/5 ${isEditing ? 'text-brand-light bg-brand-light/10' : 'text-white/20 hover:text-brand-light'}`}
              >
                <Settings size={14} />
              </button>
            </Tooltip>

            {isMainWindow() && <ChronoToggle projectPath={path} />}

            {dragHandleProps && (
              <Tooltip text="Drag to reorder">
                <div
                  {...dragHandleProps}
                  className="p-1 px-2 cursor-grab active:cursor-grabbing text-white/10 hover:text-white/30 transition-colors rounded hover:bg-white/5"
                >
                  <GripVertical size={18} />
                </div>
              </Tooltip>
            )}

            {!isEditing && (
              <Tooltip text={links?.github ? "View Source (GitHub)" : "No GitHub link configured"}>
                <button
                  onClick={() => links?.github && handleOpenLink(links.github)}
                  disabled={!links?.github}
                  className={`p-1.5 rounded-md bg-white/5 transition-all flex items-center gap-1.5 ${
                    links?.github ? "text-white/30 hover:text-white hover:bg-white/10" : "opacity-30 cursor-not-allowed text-white/10"
                  }`}
                >
                  <Github size={14} />
                  <span className="text-[10px] uppercase tracking-tighter font-bold">Repo</span>
                </button>
              </Tooltip>
            )}
          </div>

          {/* Description: edited in place with the pencil (Ctrl+Enter saves,
              Escape cancels), not through the settings form. */}
          {editingDescription ? (
            <div className="mt-1 mb-3">
              <textarea
                autoFocus
                value={descriptionDraft}
                onChange={(e) => setDescriptionDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setEditingDescription(false);
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void saveDescription();
                  }
                }}
                placeholder="Short summary of the project…"
                className="bg-white/5 border border-white/10 rounded px-2 py-1 text-sm text-white/70 w-full h-16 focus:outline-none focus:border-brand-light/40 resize-y"
              />
              <div className="flex justify-end gap-1.5 mt-1.5">
                <button
                  onClick={() => setEditingDescription(false)}
                  className="px-2.5 py-1 rounded-md bg-white/5 text-white/60 hover:bg-white/10 text-[10px] font-bold uppercase tracking-wider transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={() => void saveDescription()}
                  className="px-2.5 py-1 rounded-md bg-brand text-white hover:bg-brand-dark text-[10px] font-bold uppercase tracking-wider transition-colors"
                >
                  Save
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-1.5 mb-3">
              <p className={`flex-1 min-w-0 text-sm line-clamp-2 ${description ? 'text-ink-dim' : 'text-white/25 italic'}`}>
                {description || 'No description'}
              </p>
              <button
                onClick={() => {
                  setDescriptionDraft(description || '');
                  setEditingDescription(true);
                }}
                title="Edit description"
                className="p-0.5 mt-0.5 rounded text-white/25 hover:text-brand-light transition-colors shrink-0"
              >
                <Pencil size={12} />
              </button>
              <InfoTip text={HELP.description} />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 mt-3">
            {isEditing ? (
              <span className="flex items-center gap-1.5">
                <input
                  name="project_type"
                  value={formData.project_type}
                  onChange={handleInputChange}
                  placeholder="Type (e.g. Tauri)"
                  className="bg-white/5 border border-white/10 rounded-full px-3 py-1 text-xs text-brand-light w-36 focus:outline-none focus:border-brand-light/40 transition-all"
                />
                <InfoTip text={HELP.type} />
              </span>
            ) : (
              <Tooltip text={`Project type${project_type === 'Unknown' ? ' — not auto-detected, set it in settings' : ''}`}>
                <span className="text-xs font-medium px-2.5 py-1 rounded-md bg-surface-raised text-ink-dim border border-line">
                  {project_type}
                </span>
              </Tooltip>
            )}

            {/* The project's port and dev command stay as settings: the
                sidebar's address toggles fall back to them. Only the card's
                own "localhost" launch button is gone. */}
            {isEditing && (
              <div className="flex items-center gap-2 flex-1">
                <span className="text-[10px] text-white/20 uppercase font-bold">Port:</span>
                <input
                  name="port"
                  value={formData.port}
                  onChange={handleInputChange}
                  placeholder="Port"
                  className="bg-white/5 border border-white/10 rounded px-2 py-0.5 text-xs text-brand-light w-20 focus:outline-none focus:border-brand-light/40"
                />
                <InfoTip text={HELP.port} />
              </div>
            )}
          </div>
        </div>
        {!isEditing && (
          <Tooltip text="Open this project's workspace" className="shrink-0 ml-3">
            <button
              onClick={handleWorkOn}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-alive text-[#06210f] border border-alive text-[11px] font-bold uppercase tracking-wider shadow-lg shadow-alive/20 hover:brightness-110 active:scale-95 transition-all"
            >
              <Play size={12} className="fill-current" /> Work on it
            </button>
          </Tooltip>
        )}
      </div>

      {isEditing ? (
        <div className="flex flex-col gap-3 mt-4 pt-4 border-t border-white/10">
          <EditField label="Folder Path" name="path" value={formData.path} onChange={handleInputChange} placeholder="C:\\path\\to\\project" help={HELP.path} />
          <EditField label="Dev Cmd" name="dev_command" value={formData.dev_command} onChange={handleInputChange} placeholder="e.g. npm run dev" help={HELP.devCommand} />
          <EditField label="App Path" name="executable_path" value={formData.executable_path} onChange={handleInputChange} placeholder="Relative or absolute path" help={HELP.appPath} />

          {/* Aliases: named shortcuts to a folder, a file or a command. */}
          <div className="flex flex-col gap-1.5">
            <FieldLabel label="Aliases" help={HELP.aliases} />
            {formData.aliases.map((a, index) => {
              const kind = aliasKind(a);
              const update = (patch: Partial<ProjectAlias>) => {
                const next = [...formData.aliases];
                next[index] = { ...a, ...patch };
                setFormData((prev) => ({ ...prev, aliases: next }));
              };
              return (
              <div key={a.id} className="flex items-center gap-2">
                <AliasIcon alias={a} size={13} className="text-white/30 shrink-0" />
                <input
                  value={a.name}
                  onChange={(e) => update({ name: e.target.value })}
                  placeholder={kind === 'command' ? 'Name (e.g. Build)' : baseName(a.path)}
                  className="w-36 shrink-0 bg-white/5 border border-white/10 rounded px-2 py-1 text-xs text-white/70 focus:outline-none focus:border-brand-light/40"
                />
                {kind === 'command' ? (
                  <input
                    value={a.command || ''}
                    onChange={(e) => update({ command: e.target.value })}
                    placeholder="Command (e.g. npm run build)"
                    className="flex-1 min-w-0 bg-white/5 border border-white/10 rounded px-2 py-1 text-[11px] font-mono text-white/70 focus:outline-none focus:border-brand-light/40"
                  />
                ) : (
                  <span title={a.path} className="flex-1 min-w-0 truncate text-[10px] font-mono text-white/30">{a.path}</span>
                )}
                <button
                  onClick={() => setFormData((prev) => ({ ...prev, aliases: prev.aliases.filter((x) => x.id !== a.id) }))}
                  title="Remove alias (the original stays on disk)"
                  className="p-1 text-white/20 hover:text-red-400 transition-colors shrink-0"
                >
                  <Trash2 size={14} />
                </button>
              </div>
              );
            })}
            <div className="grid grid-cols-3 gap-2">
              <button
                onClick={() => void addAlias(true)}
                className="py-1.5 border border-dashed border-white/10 rounded text-[10px] text-white/30 hover:text-white/50 hover:border-white/20 transition-all flex items-center justify-center gap-2"
              >
                <FolderPlus size={12} /> Add folder
              </button>
              <button
                onClick={() => void addAlias(false)}
                className="py-1.5 border border-dashed border-white/10 rounded text-[10px] text-white/30 hover:text-white/50 hover:border-white/20 transition-all flex items-center justify-center gap-2"
              >
                <FilePlus size={12} /> Add file
              </button>
              <button
                onClick={addCommandAlias}
                className="py-1.5 border border-dashed border-white/10 rounded text-[10px] text-white/30 hover:text-white/50 hover:border-white/20 transition-all flex items-center justify-center gap-2"
              >
                <SquareTerminal size={12} /> Add command
              </button>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 mt-1">
            <EditField label="GitHub" name="github" value={formData.github} onChange={handleInputChange} placeholder="URL" help={HELP.github} />
            <EditField label="Vercel" name="vercel" value={formData.vercel} onChange={handleInputChange} placeholder="URL" help={HELP.vercel} />
            <EditField label="AWS" name="aws" value={formData.aws} onChange={handleInputChange} placeholder="URL" help={HELP.aws} />

            <div className="col-span-3 space-y-2 mt-2">
              <FieldLabel label="Other Links" help={HELP.otherLinks} />
              {formData.other_links.map((link, index) => (
                <div key={index} className="flex gap-2">
                  <input 
                    value={link}
                    onChange={(e) => {
                      const newLinks = [...formData.other_links];
                      newLinks[index] = e.target.value;
                      setFormData(prev => ({ ...prev, other_links: newLinks }));
                    }}
                    placeholder="Custom Link URL"
                    className="flex-1 bg-white/5 border border-white/10 rounded px-2 py-1 text-xs text-white/60 focus:outline-none focus:border-brand-light/40"
                  />
                  <button 
                    onClick={() => {
                      const newLinks = formData.other_links.filter((_, i) => i !== index);
                      setFormData(prev => ({ ...prev, other_links: newLinks }));
                    }}
                    className="p-1 text-white/20 hover:text-red-400 transition-colors"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
              <button 
                onClick={() => setFormData(prev => ({ ...prev, other_links: [...prev.other_links, ""] }))}
                className="w-full py-1.5 border border-dashed border-white/10 rounded text-[10px] text-white/30 hover:text-white/50 hover:border-white/20 transition-all flex items-center justify-center gap-2"
              >
                <Plus size={12} /> Add Custom Link
              </button>
            </div>
          </div>

          <div className="flex justify-between items-center gap-2 mt-4">
            <Tooltip text="Remove this project from the dashboard (does not delete the folder)">
              <button
                onClick={() => setConfirmRemove(true)}
                className="px-4 py-2 rounded-lg bg-red-500/10 text-red-400/80 hover:bg-red-500/20 hover:text-red-400 transition-colors text-xs font-bold uppercase tracking-wider flex items-center gap-2"
              >
                <Trash2 size={14} /> Remove
              </button>
            </Tooltip>
            <div className="flex gap-2">
            <button
              onClick={closeSettings}
              className="px-4 py-2 rounded-lg bg-white/5 text-white/60 hover:bg-white/10 transition-colors text-xs font-bold uppercase tracking-wider flex items-center gap-2"
            >
              <X size={14} /> Cancel
            </button>
            <button 
              onClick={() => handleSave()}
              className="px-4 py-2 rounded-lg bg-brand text-white hover:bg-brand-dark transition-all shadow-lg shadow-brand/20 text-xs font-bold uppercase tracking-wider flex items-center gap-2"
            >
              <Save size={14} /> Save Config
            </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-[1.125rem] mt-auto pt-4 border-t border-line-soft">
          {/* Group 1: Aliases — the user's own shortcuts to folders and files */}
          <div className="flex items-center gap-2">
            <span className="text-[10px] uppercase tracking-wider text-ink-faint font-semibold w-24 shrink-0 whitespace-nowrap">Aliases</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {aliases.length > 0 ? (
                aliases.map((a) => (
                  <ActionButton
                    key={a.id}
                    icon={<AliasIcon alias={a} size={14} />}
                    label={a.name}
                    keepCase
                    onClick={() => handleOpenAlias(a)}
                    title={aliasTarget(a)}
                  />
                ))
              ) : (
                <span className="text-[10px] text-ink-faint italic">None yet — add one in the project settings</span>
              )}
            </div>
          </div>

          {/* Group 3: Apps — external programs */}
          <div className="flex items-center gap-2">
            <span className="text-[10px] uppercase tracking-wider text-ink-faint font-semibold w-24 shrink-0 whitespace-nowrap">Apps</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <ActionButton
                icon={<Code2 size={14} />}
                label="VS Code"
                onClick={handleOpenVSCode}
                title="Open in Visual Studio Code"
              />

              <ActionButton
                icon={<ExternalLink size={14} />}
                label="Launch Program"
                onClick={() => executable_path && handleOpenPath(executable_path)}
                disabled={!executable_path}
                title={executable_path ? "Launch Application" : "No executable path configured"}
              />
            </div>
          </div>

          {/* Group 4: Links */}
          <div className="flex items-center gap-2">
            <span className="text-[10px] uppercase tracking-wider text-ink-faint font-semibold w-24 shrink-0 whitespace-nowrap">Links</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <ActionButton
                icon={<Github size={14} />}
                label="GitHub"
                onClick={() => links?.github && handleOpenLink(links.github)}
                disabled={!links?.github}
                title={links?.github ? "Open GitHub repository" : "No GitHub link configured"}
              />
              <ActionButton
                icon={<Globe size={14} />}
                label="Vercel"
                onClick={() => links?.vercel && handleOpenLink(links.vercel)}
                disabled={!links?.vercel}
                title={links?.vercel ? "Open Vercel deployment" : "No Vercel link configured"}
              />
              <ActionButton
                icon={<Cloud size={14} />}
                label="AWS"
                onClick={() => links?.aws && handleOpenLink(links.aws)}
                disabled={!links?.aws}
                title={links?.aws ? "Open AWS console" : "No AWS link configured"}
              />
              {links?.other?.map((url, i) => (
                <ActionButton
                  key={i}
                  icon={<Link size={14} />}
                  label={`Link ${i + 1}`}
                  onClick={() => handleOpenLink(url)}
                  title={url}
                />
              ))}
            </div>
          </div>
        </div>
      )}

      {confirmRemove && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4"
          onClick={() => setConfirmRemove(false)}
        >
          <div
            className="w-full max-w-sm bg-[#18181b] border border-white/10 shadow-2xl rounded-[10px] p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 mb-2">
              <Trash2 size={16} className="text-red-400" />
              <h3 className="text-sm font-bold text-white">Remove “{name}”?</h3>
            </div>
            <p className="text-xs text-white/50 mb-6 leading-relaxed">
              This only removes it from the Equilibrium dashboard. The folder on your disk is left untouched.
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmRemove(false)}
                className="px-4 py-2 rounded-lg bg-white/5 text-white/60 hover:bg-white/10 transition-colors text-xs font-bold uppercase tracking-wider"
              >
                Cancel
              </button>
              <button
                onClick={handleRemove}
                className="px-4 py-2 rounded-lg bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors text-xs font-bold uppercase tracking-wider flex items-center gap-2"
              >
                <Trash2 size={14} /> Remove
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// What each project setting is for, shown in the "i" bubble beside it.
const HELP = {
  name: "Name shown on the dashboard and in the sidebar. The folder on disk keeps its own name.",
  description: "Short summary shown under the project name. Click the pencil to edit it.",
  type: "Kind of project (Tauri, Next.js…). Detected automatically; shown as a badge on the card.",
  port: "Default port of the dev server. Used to create the project's first address in the sidebar.",
  path: "The project folder on disk. Changing it points the project to another folder; nothing is moved.",
  devCommand: "Command that starts the dev server (e.g. npm run dev). The sidebar's address toggles use it when an address has no command of its own.",
  appPath: "Program opened by Launch Program — relative to the project folder or absolute.",
  aliases: "Named shortcuts: a folder (opens in Explorer), a file (opens with its default program) or a command (runs in a terminal at the project's root). Renaming an alias never renames the original. Also shown as buttons in the project's row in the sidebar.",
  github: "Repository URL, opened by the GitHub and Repo buttons.",
  vercel: "Deployment URL, opened by the Vercel button.",
  aws: "Console URL, opened by the AWS button.",
  otherLinks: "Extra links, shown on the card as Link 1, Link 2…",
};

// Small "i" with an explanatory bubble on hover. Named group (`group/info`)
// so it never collides with the card's own `group` hover; the bubble wraps,
// unlike Tooltip, because explanations run to a sentence or two.
function InfoTip({ text }: { text: string }) {
  return (
    <span className="relative group/info inline-flex shrink-0 align-middle">
      <Info size={11} className="text-white/25 group-hover/info:text-brand-light transition-colors cursor-help" />
      <span
        role="tooltip"
        className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-1.5 w-56 -translate-x-1/2 translate-y-1 rounded-md border border-white/10 bg-[#0A0C10] px-2.5 py-2 text-[11px] font-normal normal-case leading-snug tracking-normal text-white/80 opacity-0 shadow-xl transition-all duration-150 group-hover/info:translate-y-0 group-hover/info:opacity-100"
      >
        {text}
      </span>
    </span>
  );
}

function FieldLabel({ label, help }: { label: string; help?: string }) {
  return (
    <label className="flex items-center gap-1 text-[9px] uppercase tracking-widest text-white/30 font-bold ml-1">
      {label}
      {help && <InfoTip text={help} />}
    </label>
  );
}

function EditField({ label, name, value, onChange, placeholder, help }: { label: string, name: string, value: string, onChange: (e: any) => void, placeholder?: string, help?: string }) {
  return (
    <div className="flex flex-col gap-1">
      <FieldLabel label={label} help={help} />
      <input 
        name={name}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        className="bg-white/5 border border-white/10 rounded-md px-3 py-1.5 text-xs text-white/70 w-full focus:outline-none focus:border-brand-light/40 transition-all font-mono"
      />
    </div>
  );
}

// Styled hover bubble. Pure CSS via a *named* group (`group/tip`) so it never
// collides with the card's own `group` hover. Renders children untouched when
// there's no text. Bubble sits above the trigger and is click-through.
function Tooltip({ text, children, className = "" }: { text?: string; children: React.ReactNode; className?: string }) {
  if (!text) return <>{children}</>;
  return (
    <span className={`relative group/tip inline-flex ${className}`}>
      {children}
      <span
        role="tooltip"
        className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-1.5 -translate-x-1/2 translate-y-1 whitespace-nowrap rounded-md border border-white/10 bg-[#0A0C10] px-2 py-1 text-[10px] font-medium text-white/80 opacity-0 shadow-xl transition-all duration-150 group-hover/tip:translate-y-0 group-hover/tip:opacity-100"
      >
        {text}
      </span>
    </span>
  );
}

// `keepCase`: show the label as typed (alias names) instead of small caps.
function ActionButton({ icon, label, onClick, title, primary = false, disabled = false, keepCase = false }: { icon: React.ReactNode, label?: string, onClick?: () => void, title?: string, primary?: boolean, disabled?: boolean, keepCase?: boolean }) {
  return (
    <Tooltip text={title} className="shrink-0">
      <button
        onClick={disabled ? undefined : (e) => { flashClick(e.currentTarget); onClick?.(); }}
        aria-label={title || label}
        disabled={disabled}
        className={`
        flex items-center gap-1.5 px-2 py-1.5 rounded-md transition-all duration-200 border text-xs font-medium shrink-0
        ${disabled ? "opacity-30 cursor-not-allowed border-line grayscale pointer-events-none" : ""}
        ${!disabled && primary
          ? "bg-alive text-[#06210f] border-alive shadow-lg shadow-alive/20 hover:brightness-110"
          : !disabled ? "bg-surface-raised text-ink-dim border-line hover:bg-surface-hi hover:text-ink hover:border-white/20" : ""}
      `}>
        {icon}
        {label && (
          <span className={keepCase ? 'text-[11px] font-medium' : 'uppercase tracking-wider text-[9px] font-bold'}>{label}</span>
        )}
      </button>
    </Tooltip>
  );
}

// Per-project time-tracking toggle shown in the card header. When running:
// pause icon + live "Nm" badge on an amber pulsing background. When idle:
// clock icon, dim. Multiple of these can be active at once across projects
// (timers compose freely — see useTimeStore).
function ChronoToggle({ projectPath }: { projectPath: string }) {
  const entries = useTimeStore((s) => s.entries);
  const running = useTimeStore((s) => s.running);
  const toggle = useTimeStore((s) => s.toggle);
  const [backdating, setBackdating] = useState(false);
  const runningId = running[projectPath];
  const runningEntry = runningId ? entries.find((e) => e.id === runningId) : undefined;
  // Only animate / re-render when this card is actually counting — saves
  // ticking 50 idle ProjectCards every 30s on a busy dashboard.
  const now = useNow(runningEntry ? 30_000 : 60_000);
  const liveMs = runningEntry ? entryDurationMs(runningEntry, now) : 0;
  const isRunning = !!runningEntry;
  return (
    <>
      <Tooltip text={isRunning ? `Tracking · click to stop` : `Start tracking · right-click to backdate the start`}>
        <button
          onClick={(e) => { e.stopPropagation(); toggle(projectPath); }}
          // Right-click on the idle toggle = "I started earlier than now".
          // Opens a picker to backdate the start while keeping it running.
          onContextMenu={(e) => {
            if (isRunning) return;
            e.preventDefault();
            e.stopPropagation();
            setBackdating(true);
          }}
          className={`p-1 px-2 rounded transition-colors flex items-center gap-1.5 ${
            isRunning
              ? 'bg-amber-500/25 text-amber-300 hover:bg-amber-500/35'
              : 'text-white/45 hover:text-amber-300 hover:bg-white/5'
          }`}
        >
          {isRunning ? <Pause size={14} /> : <Clock size={14} />}
          {isRunning && (
            <span className="text-[10px] font-mono font-bold tabular-nums tracking-tight">
              {formatMinutes(liveMs)}
            </span>
          )}
        </button>
      </Tooltip>
      {backdating && (
        <BackdateStartModal projectPath={projectPath} onClose={() => setBackdating(false)} />
      )}
    </>
  );
}

// "datetime-local" wants "YYYY-MM-DDTHH:mm" in LOCAL time (mirror of the
// helpers in TimeView — kept local to avoid a cross-component export).
function toDatetimeLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Backdated-start picker. Opened by right-clicking an idle ChronoToggle.
// Creates a RUNNING entry beginning at the chosen past instant and counting
// live until the user stops it — "I actually started at 8:00, keep tracking".
// Default seed: the end of this project's most recent session today (the
// natural "resume where the last block ended" case), else 30 min ago.
// Exported so the sidebar's WorkspaceChronoToggle can reuse the same picker.
export function BackdateStartModal({ projectPath, onClose }: { projectPath: string; onClose: () => void }) {
  const entries = useTimeStore((s) => s.entries);
  const startAt = useTimeStore((s) => s.startAt);

  const defaultStart = (() => {
    const now = Date.now();
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    let lastEnd = 0;
    for (const e of entries) {
      if (e.project_path === projectPath && !e.running) lastEnd = Math.max(lastEnd, e.end_ms);
    }
    return lastEnd >= startOfToday.getTime() ? lastEnd : now - 30 * 60_000;
  })();

  const [start, setStart] = useState(() => toDatetimeLocal(defaultStart));
  const [error, setError] = useState<string | null>(null);

  const commit = (e: React.MouseEvent) => {
    e.stopPropagation();
    const sMs = Date.parse(start);
    if (Number.isNaN(sMs)) { setError('Invalid date/time'); return; }
    if (sMs > Date.now()) { setError('Start cannot be in the future'); return; }
    startAt(projectPath, sMs);
    onClose();
  };

  const elapsedMin = Math.max(0, Math.round((Date.now() - (Date.parse(start) || Date.now())) / 60_000));

  return (
    <div
      className="fixed inset-0 z-[300] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={(e) => { e.stopPropagation(); onClose(); }}
    >
      <div className="w-full max-w-xl bg-[#18181b] border border-white/10 rounded-[10px] shadow-2xl p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <h3 className="text-sm font-bold text-white uppercase tracking-[0.2em]">Backdate start</h3>
          <button onClick={onClose} className="p-1 text-white/30 hover:text-white"><X size={14} /></button>
        </div>
        <p className="text-xs text-white/40 mb-5">
          Start the chrono at a past time and keep tracking live until you stop it.
        </p>

        <DateTimeFlipField label="Started at" value={start} onChange={setStart} />
        <p className="text-[11px] text-white/35 mb-2">≈ {formatMinutes(elapsedMin * 60_000)} ago — counting continues from here.</p>

        {error && <div className="text-xs text-rose-400 mb-3">{error}</div>}

        <div className="flex justify-end gap-2 mt-5">
          <button
            onClick={onClose}
            className="px-3 py-2 rounded-md bg-white/5 text-white/60 hover:bg-white/10 text-xs font-bold uppercase tracking-wider transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={commit}
            className="px-4 py-2 rounded-md bg-brand text-white hover:bg-brand-dark text-xs font-bold uppercase tracking-wider transition-colors"
          >
            Start
          </button>
        </div>
      </div>
    </div>
  );
}
