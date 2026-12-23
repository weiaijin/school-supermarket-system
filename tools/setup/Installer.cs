using System;
using System.IO;
using System.Drawing;
using System.Windows.Forms;
using System.Reflection;
using System.Diagnostics;
using Microsoft.Win32;
using System.Text;
using OfficeUi;

namespace OfficeSetup
{
    static class Program
    {
        private static string LogPath = Path.Combine(Path.GetTempPath(), "supermarket-setup.log");
        private static void Log(string s) { try { File.AppendAllText(LogPath, s + "\r\n"); } catch { } }

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string me = Application.ExecutablePath;
            string meName = Path.GetFileName(me);
            bool isUninstaller = meName.IndexOf("卸载", StringComparison.Ordinal) >= 0;

            if (args.Length > 0 && args[0] == "/selftest")
            {
                Log("SELFTEST isUninstaller=" + isUninstaller + " name=" + meName);
                return;
            }

            if (args.Length > 0 && args[0] == "/uninstall2")
            {
                DoUninstall(args.Length > 1 ? args[1] : "");
                return;
            }
            if ((args.Length > 0 && args[0] == "/uninstall") || isUninstaller)
            {
                string dir = Path.GetDirectoryName(me);
                Log("UNINSTALL_ENTER name=" + meName + " dir=" + dir);
                DialogResult c = Ui.Confirm(null, "卸载", "卸载本程序？数据会保留。", true);
                if (c != DialogResult.Yes) { Log("UNINSTALL_CANCEL"); return; }
                Log("UNINSTALL_CONFIRM");
                string tmp = Path.Combine(Path.GetTempPath(), "supermarket-uninstall.exe");
                try { File.Copy(me, tmp, true); } catch { }
                try
                {
                    Process.Start(new ProcessStartInfo(tmp, "/uninstall2 \"" + dir + "\"") { UseShellExecute = true });
                }
                catch { DoUninstall(dir); }
                return;
            }
            if (args.Length > 0 && args[0] == "/silent")
            {
                string d = args.Length > 1 ? args[1] : DefaultDir();
                try { File.WriteAllText(LogPath, ""); } catch { }
                try
                {
                    Install(d, true, true, true);
                    Log("SILENT_DONE " + d);
                }
                catch (Exception ex) { Log("SILENT_ERR " + ex); }
                return;
            }
            Application.Run(new SetupForm());
        }

        internal static string SystemDrive()
        {
            try { return Path.GetPathRoot(Environment.SystemDirectory); }
            catch { return "C:\\"; }
        }

        internal static string DataDrive()
        {
            string sys = SystemDrive(), best = "";
            try
            {
                foreach (DriveInfo di in DriveInfo.GetDrives())
                {
                    if (!di.IsReady || di.DriveType != DriveType.Fixed) continue;
                    string root = di.Name;
                    if (string.Equals(root, sys, StringComparison.OrdinalIgnoreCase)) continue;
                    if (di.AvailableFreeSpace < 10L * 1024 * 1024 * 1024) continue;
                    if (best.Length == 0 || string.Compare(root, best, StringComparison.OrdinalIgnoreCase) < 0)
                        best = root;
                }
            }
            catch { }
            return best.Length > 0 ? best : sys;
        }

        internal static string DataCenterRoot()
        {
            return Path.Combine(DataDrive(), "01 校超市管理系统数据中心");
        }

        internal static string DefaultDir()
        {
            return Path.Combine(DataDrive(), "Programs", "校超市管理系统");
        }

        internal static string DataDir()
        {
            return Path.Combine(DataCenterRoot(), ".系统数据");
        }

        internal static string CurrentTerm()
        {
            DateTime now = DateTime.Now;
            int y = now.Year, m = now.Month, d = now.Day;
            if ((m == 8 && d >= 26) || m >= 9) return y + "-" + (y + 1) + "学年第一学期";
            return (y - 1) + "-" + y + "学年第二学期";
        }

        private static readonly System.Collections.Generic.Dictionary<string, string[]> ProjectFolders =
            new System.Collections.Generic.Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase)
        {
            { "超市台账",   new string[] { "表格", "下载模板", "文档" } },
            { "数据备份",   new string[] { "历史快照" } },
            { "数据包",     new string[] { } },
            { "首页图片",   new string[] { } }
        };

        private static void PruneLegacyProjectDirs(string termDir,
            System.Collections.Generic.Dictionary<string, string[]> folders)
        {
            try
            {
                if (!Directory.Exists(termDir)) return;
                foreach (string d in Directory.GetDirectories(termDir))
                {
                    string name = Path.GetFileName(d);
                    if (name.StartsWith(".")) continue;
                    if (!folders.ContainsKey(name))
                    {
                        if (Directory.GetFiles(d, "*", SearchOption.AllDirectories).Length == 0)
                            Directory.Delete(d, true);
                        continue;
                    }
                    var allowed = new System.Collections.Generic.HashSet<string>(
                        folders[name], StringComparer.OrdinalIgnoreCase);
                    allowed.Add("历史快照");
                    foreach (string sub in Directory.GetDirectories(d))
                    {
                        string sn = Path.GetFileName(sub);
                        if (allowed.Contains(sn)) continue;
                        if (Directory.GetFiles(sub, "*", SearchOption.AllDirectories).Length > 0) continue;
                        Directory.Delete(sub, true);
                    }
                }
            }
            catch { }
        }

        internal static void EnsureDataCenter(string center)
        {
            string termDir = Path.Combine(center, CurrentTerm());
            foreach (var kv in ProjectFolders)
            {
                string project = Path.Combine(termDir, kv.Key);
                Directory.CreateDirectory(project);
                foreach (string sub in kv.Value)
                    Directory.CreateDirectory(Path.Combine(project, sub));
            }
            PruneLegacyProjectDirs(termDir, ProjectFolders);
            Directory.CreateDirectory(Path.Combine(center, ".系统数据"));
            HideSystemFolders(center);
        }

        internal static void HideSystemFolders(string center)
        {
            try
            {
                foreach (string name in new string[] { ".系统数据", "程序" })
                {
                    string p = Path.Combine(center, name);
                    if (!Directory.Exists(p)) continue;
                    var a = File.GetAttributes(p);
                    if ((a & FileAttributes.Hidden) == 0)
                        File.SetAttributes(p, a | FileAttributes.Hidden);
                }
            }
            catch { }
        }

        // 解压内嵌 zip 载荷：优先 .NET Framework 自带的 System.IO.Compression，
        // 失败时回退到 Shell.Application（按 FullName 路径传参）
        private static void ExtractPayload(string zipFile, string dir)
        {
            Log("EXTRACT start");
            bool done = false;
            // 优先用随 exe 一起释放的 System.IO.Compression 程序集（纯托管，最可靠）
            try
            {
                string appDir = Path.GetDirectoryName(Application.ExecutablePath);
                string fsDll = Path.Combine(appDir, "System.IO.Compression.FileSystem.dll");
                if (!File.Exists(fsDll))
                {
                    Assembly asm = Assembly.GetExecutingAssembly();
                    foreach (string res in new string[] { "System.IO.Compression.FileSystem.dll", "System.IO.Compression.dll" })
                    {
                        Stream rs = asm.GetManifestResourceStream(res);
                        if (rs == null) continue;
                        using (rs)
                        using (FileStream fo = new FileStream(Path.Combine(appDir, res), FileMode.Create, FileAccess.Write))
                            rs.CopyTo(fo);
                    }
                }
                if (File.Exists(fsDll))
                {
                    Assembly zipAsm = Assembly.LoadFrom(fsDll);
                    Type zf = zipAsm.GetType("System.IO.Compression.ZipFile");

                    // 逐条目覆盖解压。.NET Framework 的 ExtractToDirectory 遇到已存在文件会直接抛异常，
                    // 覆盖安装时会导致程序文件没被替换（旧版残留），所以这里手动写，FileMode.Create 强制覆盖。
                    try
                    {
                        object archive = zf.InvokeMember("OpenRead", BindingFlags.InvokeMethod, null, null,
                            new object[] { zipFile });
                        if (archive != null)
                        {
                            Type at = archive.GetType();
                            System.Collections.IEnumerable entries =
                                (System.Collections.IEnumerable)at.GetProperty("Entries").GetValue(archive, null);
                            int cnt = 0;
                            foreach (object en in entries)
                            {
                                Type et = en.GetType();
                                string name = (string)et.GetProperty("FullName").GetValue(en, null);
                                if (string.IsNullOrEmpty(name)) continue;
                                string target = Path.Combine(dir, name.Replace('/', Path.DirectorySeparatorChar));
                                if (name.EndsWith("/") || name.EndsWith("\\"))
                                {
                                    Directory.CreateDirectory(target);
                                    continue;
                                }
                                string parent = Path.GetDirectoryName(target);
                                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                                object es = et.GetMethod("Open").Invoke(en, null);
                                using (Stream ss = (Stream)es)
                                using (FileStream fo = new FileStream(target, FileMode.Create, FileAccess.Write))
                                    ss.CopyTo(fo);
                                cnt++;
                            }
                            try { ((IDisposable)archive).Dispose(); } catch { }
                            done = cnt > 0;
                            Log("EXTRACT manual OK files=" + cnt);
                        }
                    }
                    catch (Exception e2) { Log("EXTRACT manual fail: " + e2.GetType().Name + " " + e2.Message); }

                    if (!done)
                    {
                        zf.InvokeMember("ExtractToDirectory", BindingFlags.InvokeMethod, null, null,
                            new object[] { zipFile, dir });
                        done = true;
                        Log("EXTRACT via ZipFile OK");
                    }
                }
            }
            catch (Exception e) { Log("EXTRACT ZipFile fail: " + e.GetType().Name + " " + e.Message); }

            if (!done)
            {
                // 最后兜底：把 zip 当文件夹，逐个条目「全部覆盖」复制到安装目录
                Type t = Type.GetTypeFromProgID("Shell.Application");
                object sh = Activator.CreateInstance(t);
                object srcFold = t.InvokeMember("NameSpace", BindingFlags.InvokeMethod, null, sh,
                    new object[] { Path.GetFullPath(zipFile) });
                object dst = t.InvokeMember("NameSpace", BindingFlags.InvokeMethod, null, sh,
                    new object[] { Path.GetFullPath(dir) });
                // 4=不显示进度 16=不弹目录确认 512=全部覆盖且不询问
                t.InvokeMember("CopyHere", BindingFlags.InvokeMethod, null, dst,
                    new object[] { srcFold, 532 });
                Log("EXTRACT via Shell.CopyHere(folder) issued");
            }

            // 等待目标目录出现主程序（Shell 解压是异步的）
            string exe = Path.Combine(dir, "校超市管理系统.exe");
            for (int i = 0; i < 240 && !File.Exists(exe); i++) System.Threading.Thread.Sleep(250);
            if (!File.Exists(exe)) throw new Exception("解压后未找到主程序，请重试安装。");
            Log("EXTRACT verified");
        }

        internal static void Install(string dir, bool desk, bool start, bool migrate)
        {
            dir = (dir ?? "").Trim();
            if (dir.Length == 0) dir = DefaultDir();
            Log("INSTALL dir=" + dir);
            Directory.CreateDirectory(dir);
            string data = DataDir();
            string center = DataCenterRoot();
            Directory.CreateDirectory(data);
            EnsureDataCenter(center);
            Log("DATACENTER ready");

            // 覆盖前先结束正在运行的本程序进程
            try
            {
                int killed = 0;
                foreach (Process p in Process.GetProcessesByName("校超市管理系统"))
                {
                    try
                    {
                        Log("KILL PID=" + p.Id);
                        p.Kill();
                        p.WaitForExit(3000);
                        killed++;
                    }
                    catch (Exception ex) { Log("KILL_FAIL " + ex.Message); }
                }
                if (killed > 0) Log("KILLED_TOTAL=" + killed);
            }
            catch (Exception ex) { Log("KILL_SCAN_ERR " + ex.Message); }

            // 1) 释放内嵌的 zip 载荷到安装目录
            string tmpZip = Path.Combine(Path.GetTempPath(), "supermarket-payload-" + Guid.NewGuid().ToString("N") + ".zip");
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                Log("RESOURCES " + string.Join(",", asm.GetManifestResourceNames()));
                using (Stream src = asm.GetManifestResourceStream("payload.zip"))
                {
                    if (src == null) throw new Exception("安装载荷缺失");
                    using (FileStream fs = new FileStream(tmpZip, FileMode.Create, FileAccess.Write))
                        src.CopyTo(fs);
                }
                Log("ZIP wrote " + new FileInfo(tmpZip).Length);
                ExtractPayload(tmpZip, dir);
                Log("EXTRACTED");
            }
            finally
            {
                try { if (File.Exists(tmpZip)) File.Delete(tmpZip); } catch { }
            }

            // 2) 数据位置配置
            string cfg = Path.Combine(dir, "storage.cfg");
            File.WriteAllText(cfg, "dataCenter=" + center + "\r\ndataDir=" + data + "\r\n");
            Log("DATA " + data);
            Log("CENTER " + center);

            // 3) 迁移已有数据
            if (migrate)
            {
                string[] olds = new string[] {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                        "校超市管理系统", "Data"),
                    Path.Combine(DataDrive(), "Programs", "校超市管理系统", "data")
                };
                foreach (string oldData in olds)
                    if (Directory.Exists(oldData) && !HasAnyFile(data))
                        Log("MIGRATED " + CopyTree(oldData, data) + " from " + oldData);
            }

            // 4) 桌面 / 开始菜单快捷方式
            string exe = Path.Combine(dir, "校超市管理系统.exe");
            string ico = Path.Combine(dir, "校超市.ico");
            if (!File.Exists(ico)) ico = exe;
            if (desk)
                TryShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    "校超市管理系统.lnk"), exe, ico, dir);
            if (start)
                TryShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu),
                    "Programs", "校超市管理系统.lnk"), exe, ico, dir);

            // 5) 卸载器 + 控制面板「程序和功能」卸载项
            string un = Path.Combine(dir, "卸载 校超市管理系统.exe");
            try { File.Copy(Application.ExecutablePath, un, true); } catch { }
            try
            {
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Uninstall\校超市管理系统"))
                {
                    k.SetValue("DisplayName", "校超市管理系统");
                    k.SetValue("DisplayVersion", "1.0.0");
                    k.SetValue("Publisher", "榮玲康胶队中小学");
                    k.SetValue("DisplayIcon", (File.Exists(ico) ? ico : exe) + ",0");
                    k.SetValue("InstallLocation", dir);
                    k.SetValue("UninstallString", "\"" + un + "\"");
                    k.SetValue("NoModify", 1);
                    k.SetValue("NoRepair", 1);
                }
                Log("REG OK");
            }
            catch (Exception e) { Log("REG ERR " + e.Message); }
        }

        private static bool HasAnyFile(string dir)
        {
            try
            {
                if (Directory.GetFiles(dir).Length > 0) return true;
                foreach (string d in Directory.GetDirectories(dir)) if (HasAnyFile(d)) return true;
            }
            catch { }
            return false;
        }

        private static int CopyTree(string src, string dst)
        {
            int n = 0;
            try { Directory.CreateDirectory(dst); } catch { }
            try
            {
                foreach (string f in Directory.GetFiles(src))
                {
                    string name = Path.GetFileName(f);
                    if (name.Equals("LOCK", StringComparison.OrdinalIgnoreCase) ||
                        name.StartsWith("Singleton", StringComparison.OrdinalIgnoreCase) ||
                        name.EndsWith(".lock", StringComparison.OrdinalIgnoreCase)) continue;
                    try { File.Copy(f, Path.Combine(dst, name), true); n++; } catch { }
                }
            }
            catch { }
            try
            {
                foreach (string d in Directory.GetDirectories(src))
                    n += CopyTree(d, Path.Combine(dst, Path.GetFileName(d)));
            }
            catch { }
            return n;
        }

        internal static void TryShortcut(string lnk, string exe, string ico, string dir)
        {
            try
            {
                Type t = Type.GetTypeFromProgID("WS" + "cript.Shell");
                if (t == null) throw new Exception("no shell");
                object sh = Activator.CreateInstance(t);
                object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, sh,
                    new object[] { lnk });
                Type st = sc.GetType();
                st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { exe });
                st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { dir });
                st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc,
                    new object[] { (File.Exists(ico) ? ico : exe) + ",0" });
                st.InvokeMember("Description", BindingFlags.SetProperty, null, sc,
                    new object[] { "校超市管理系统 · 桌面版" });
                st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
                Log("LNK " + lnk);
            }
            catch (Exception e) { Log("LNK ERR " + e.Message); }
        }

        private static void DoUninstall(string dir)
        {
            foreach (Process p in Process.GetProcessesByName("校超市管理系统"))
            {
                try { p.Kill(); p.WaitForExit(3000); } catch { }
            }
            foreach (string p in new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "校超市管理系统.lnk"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs", "校超市管理系统.lnk")
            })
            { try { File.Delete(p); } catch { } }
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(
                    @"Software\Microsoft\Windows\CurrentVersion\Uninstall\校超市管理系统", false);
            }
            catch { }
            if (dir.Length > 0 && Directory.Exists(dir))
            { try { Directory.Delete(dir, true); } catch { } }
            Ui.Success(null, "已卸载", "数据已保留。");
        }
    }

    class SetupForm : Form
    {
        private TextBox txtDir;
        private CheckBox chkDesk, chkStart;
        private Button btnInstall, btnBrowse, btnCancel, btnLaunch, btnDone;
        private Label lblStatus, lblDone;

        public SetupForm()
        {
            Text = "校超市管理系统 · 安装";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ClientSize = new Size(520, 330);
            BackColor = Color.White;
            try { Icon = new Icon(Path.Combine(Application.StartupPath, "校超市.ico")); }
            catch { try { Icon = SystemIcons.Application; } catch { } }

            Label head = new Label();
            head.Text = "校超市管理系统 · 安装到电脑";
            head.Font = new Font("微软雅黑", 15F, FontStyle.Bold);
            head.ForeColor = Color.FromArgb(30, 60, 114);
            head.SetBounds(24, 20, 470, 32);
            Controls.Add(head);

            Label info = new Label();
            info.Text = "安装后会在桌面和开始菜单生成图标，可在「设置 → 应用」或控制面板中卸载。\n数据保存在独立的用户目录，卸载或重装都不会丢失。";
            info.Font = new Font("微软雅黑", 9F);
            info.ForeColor = Color.FromArgb(80, 88, 100);
            info.SetBounds(24, 58, 470, 44);
            Controls.Add(info);

            Label lab = new Label();
            lab.Text = "安装位置：";
            lab.SetBounds(24, 112, 470, 20);
            Controls.Add(lab);

            txtDir = new TextBox();
            txtDir.Text = Program.DefaultDir();
            txtDir.SetBounds(24, 134, 400, 26);
            Controls.Add(txtDir);

            btnBrowse = new Button();
            btnBrowse.Text = "浏览…";
            btnBrowse.SetBounds(432, 133, 64, 28);
            btnBrowse.Click += delegate
            {
                FolderBrowserDialog d = new FolderBrowserDialog();
                d.Description = "选择安装位置";
                d.SelectedPath = txtDir.Text;
                if (d.ShowDialog(this) == DialogResult.OK) txtDir.Text = d.SelectedPath;
            };
            Controls.Add(btnBrowse);

            chkDesk = new CheckBox();
            chkDesk.Text = "创建桌面快捷方式";
            chkDesk.Checked = true;
            chkDesk.SetBounds(24, 176, 220, 22);
            Controls.Add(chkDesk);

            chkStart = new CheckBox();
            chkStart.Text = "创建开始菜单快捷方式";
            chkStart.Checked = true;
            chkStart.SetBounds(250, 176, 240, 22);
            Controls.Add(chkStart);

            lblStatus = new Label();
            lblStatus.Text = "";
            lblStatus.SetBounds(24, 208, 470, 22);
            lblStatus.ForeColor = Color.FromArgb(42, 160, 100);
            Controls.Add(lblStatus);

            btnInstall = new Button();
            btnInstall.Text = "立即安装";
            btnInstall.SetBounds(296, 266, 100, 36);
            btnInstall.BackColor = Color.FromArgb(30, 96, 190);
            btnInstall.ForeColor = Color.White;
            btnInstall.FlatStyle = FlatStyle.Flat;
            btnInstall.Click += delegate { DoInstall(); };
            Controls.Add(btnInstall);

            btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.SetBounds(406, 266, 90, 36);
            btnCancel.Click += delegate { Close(); };
            Controls.Add(btnCancel);

            lblDone = new Label();
            lblDone.Text = "安装完成，可从桌面打开。";
            lblDone.Font = new Font("微软雅黑", 10F);
            lblDone.SetBounds(24, 120, 470, 30);
            lblDone.Visible = false;
            Controls.Add(lblDone);

            btnLaunch = new Button();
            btnLaunch.Text = "立即启动";
            btnLaunch.SetBounds(296, 266, 100, 36);
            btnLaunch.Visible = false;
            btnLaunch.Click += delegate
            {
                try { Process.Start(Path.Combine(txtDir.Text, "校超市管理系统.exe")); } catch { }
                Close();
            };
            Controls.Add(btnLaunch);

            btnDone = new Button();
            btnDone.Text = "完成";
            btnDone.SetBounds(406, 266, 90, 36);
            btnDone.Visible = false;
            btnDone.Click += delegate { Close(); };
            Controls.Add(btnDone);
        }

        private void DoInstall()
        {
            btnInstall.Enabled = false;
            btnBrowse.Enabled = false;
            btnCancel.Enabled = false;
            lblStatus.Text = "正在安装，请稍候…";
            Application.DoEvents();
            try
            {
                Program.Install(txtDir.Text, chkDesk.Checked, chkStart.Checked, true);
                lblStatus.Text = "";
                headHide();
                lblDone.Visible = true;
                btnInstall.Visible = false;
                btnCancel.Visible = false;
                btnLaunch.Visible = true;
                btnDone.Visible = true;
            }
            catch (Exception ex)
            {
                Ui.Error(this, "安装失败", ex.Message);
                btnInstall.Enabled = true;
                btnBrowse.Enabled = true;
                btnCancel.Enabled = true;
                lblStatus.Text = "";
            }
        }

        private void headHide()
        {
            txtDir.Visible = false;
            btnBrowse.Visible = false;
            chkDesk.Visible = false;
            chkStart.Visible = false;
            foreach (Control c in Controls)
                if (c is Label && c != lblDone && c != lblStatus && c.Text.IndexOf("安装位置") >= 0)
                    c.Visible = false;
        }
    }
}
