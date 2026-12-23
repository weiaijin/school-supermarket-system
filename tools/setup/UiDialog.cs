using System;
using System.IO;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace OfficeUi
{
    public enum MsgKind { Info, Success, Warn, Error, Question }

    public sealed class NiceButtonSpec
    {
        public string Text;
        public DialogResult Result;
        public bool Primary;
        public Action Click;
        public NiceButtonSpec(string text, DialogResult result, bool primary, Action click = null)
        { Text = text; Result = result; Primary = primary; Click = click; }
    }

    internal sealed class NiceDialog : Form
    {
        private readonly MsgKind kind;
        private readonly string titleText;
        private readonly string messageText;
        private readonly string detailText;
        private readonly string detailSub;
        private readonly int bodyH;      // 正文实际需要的高度（自适应，避免文字被裁）
        private readonly int detailY;    // 详情卡片起始 Y
        private const int HeaderH = 46;
        private const int Radius = 12;

        public NiceDialog(string title, string message, MsgKind kind,
            string detailText, string detailSub, NiceButtonSpec[] buttons, int width, int height)
        {
            this.kind = kind;
            this.titleText = title;
            this.messageText = message;
            this.detailText = detailText;
            this.detailSub = detailSub;

            // 关键：按正文实际行数算高度，而不是把文字硬塞进固定 46px 区域。
            // 之前「使用说明」第三行被裁掉，就是因为区域高度写死。
            int bodyW = width - 98;
            int need = 46;
            if (!string.IsNullOrEmpty(messageText))
            {
                using (var mf = new Font("Microsoft YaHei", 9F))
                {
                    Size sz = TextRenderer.MeasureText(messageText, mf,
                        new Size(bodyW, int.MaxValue), TextFormatFlags.WordBreak);
                    need = Math.Max(46, sz.Height + 8);
                }
            }
            bodyH = need;
            detailY = 52 + bodyH + 6;
            int minH = 52 + bodyH + (string.IsNullOrEmpty(detailText) ? 0 : 56) + 62;
            if (height < minH) height = minH;

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;
            BackColor = Color.White;
            ClientSize = new Size(width, height);
            Font = new Font("Microsoft YaHei", 9F);
            KeyPreview = true;
            DoubleBuffered = true;

            // 底部按钮（右对齐）
            int by = height - 54;
            int x = width - 22;
            for (int i = buttons.Length - 1; i >= 0; i--)
            {
                var s = buttons[i];
                // 按文字动态测量宽度，保证「打开所在文件夹」等较长文案不被截断
                int bw = Math.Max(s.Primary ? 92 : 84,
                    TextRenderer.MeasureText(s.Text, new Font("Microsoft YaHei", 9F)).Width + 22);
                var b = new Button
                {
                    Text = s.Text,
                    Size = new Size(bw, 34),
                    Location = new Point(x - bw, by),
                    FlatStyle = FlatStyle.Flat,
                    Font = new Font("Microsoft YaHei", 9F),
                    Cursor = Cursors.Hand,
                    DialogResult = s.Result
                };
                b.FlatAppearance.BorderSize = 0;
                if (s.Primary)
                {
                    b.BackColor = Color.FromArgb(47, 111, 187);
                    b.ForeColor = Color.White;
                    b.FlatAppearance.MouseOverBackColor = Color.FromArgb(37, 94, 165);
                    b.FlatAppearance.MouseDownBackColor = Color.FromArgb(28, 80, 146);
                }
                else
                {
                    b.BackColor = Color.FromArgb(243, 246, 250);
                    b.ForeColor = Color.FromArgb(70, 82, 98);
                    b.FlatAppearance.MouseOverBackColor = Color.FromArgb(230, 236, 244);
                    b.FlatAppearance.MouseDownBackColor = Color.FromArgb(218, 226, 237);
                }
                NiceButtonSpec spec = s;
                b.Click += (a, e) => { try { if (spec.Click != null) spec.Click(); } catch { } };
                Controls.Add(b);
                x -= bw + 10;
            }

            // 关闭按钮（右上角）
            var close = new Label
            {
                Text = "×",
                Size = new Size(30, 30),
                Location = new Point(width - 40, 10),
                Font = new Font("Microsoft YaHei", 15F),
                ForeColor = Color.FromArgb(150, 160, 175),
                Cursor = Cursors.Hand,
                TextAlign = ContentAlignment.MiddleCenter
            };
            close.Click += (a, e) => { DialogResult = DialogResult.Cancel; Close(); };
            Controls.Add(close);

            KeyDown += (a, e) =>
            {
                if (e.KeyCode == Keys.Escape) { DialogResult = DialogResult.Cancel; Close(); }
                else if (e.KeyCode == Keys.Enter)
                {
                    foreach (Control c in Controls)
                        if (c is Button && ((Button)c).DialogResult != DialogResult.None)
                        { ((Button)c).PerformClick(); break; }
                }
            };
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            try
            {
                using (var gp = new GraphicsPath())
                {
                    gp.AddArc(0, 0, Radius, Radius, 180, 90);
                    gp.AddArc(Width - Radius, 0, Radius, Radius, 270, 90);
                    gp.AddArc(Width - Radius, Height - Radius, Radius, Radius, 0, 90);
                    gp.AddArc(0, Height - Radius, Radius, Radius, 90, 90);
                    gp.CloseFigure();
                    Region = new Region(gp);
                }
            }
            catch { }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            // 顶部主题色条
            Color accent = KindColor();
            using (var brush = new SolidBrush(accent))
                g.FillRectangle(brush, 0, 0, Width, 4);
            // 圆形图标
            DrawBadge(g, accent, 22, 24, 42);
            // 标题
            using (var f = new Font("Microsoft YaHei", 13F, FontStyle.Bold))
            using (var br = new SolidBrush(Color.FromArgb(35, 45, 60)))
                g.DrawString(titleText, f, br, 76, 24);
            // 正文（高度自适应）
            if (!string.IsNullOrEmpty(messageText))
                using (var f = new Font("Microsoft YaHei", 9F))
                using (var br = new SolidBrush(Color.FromArgb(110, 120, 135)))
                    g.DrawString(messageText, f, br, new RectangleF(76, 52, Width - 98, bodyH));
            // 详情卡片（文件名 + 路径）
            if (!string.IsNullOrEmpty(detailText))
            {
                int cy = detailY, ch = 48;
                using (var gp = RoundRect(22, cy, Width - 44, ch, 8))
                using (var br = new SolidBrush(Color.FromArgb(246, 249, 253)))
                using (var pen = new Pen(Color.FromArgb(224, 232, 243)))
                { g.FillPath(br, gp); g.DrawPath(pen, gp); }
                using (var f = new Font("Microsoft YaHei", 9.5F, FontStyle.Bold))
                using (var br = new SolidBrush(Color.FromArgb(40, 100, 178)))
                    g.DrawString(Ellipsis(detailText, g, f, Width - 76),
                        f, br, 36, cy + 7);
                if (!string.IsNullOrEmpty(detailSub))
                    using (var f = new Font("Microsoft YaHei", 8F))
                    using (var br = new SolidBrush(Color.FromArgb(140, 150, 165)))
                        g.DrawString(Ellipsis(detailSub, g, f, Width - 76),
                            f, br, 36, cy + 27);
            }
            // 卡片外边框
            using (var pen = new Pen(Color.FromArgb(214, 222, 233)))
            {
                var r = new Rectangle(0, 0, Width - 1, Height - 1);
                using (var gp = new GraphicsPath())
                {
                    gp.AddArc(r.Left, r.Top, Radius, Radius, 180, 90);
                    gp.AddArc(r.Right - Radius, r.Top, Radius, Radius, 270, 90);
                    gp.AddArc(r.Right - Radius, r.Bottom - Radius, Radius, Radius, 0, 90);
                    gp.AddArc(r.Left, r.Bottom - Radius, Radius, Radius, 90, 90);
                    gp.CloseFigure();
                    g.DrawPath(pen, gp);
                }
            }
        }

        private Color KindColor()
        {
            switch (kind)
            {
                case MsgKind.Success: return Color.FromArgb(42, 160, 100);
                case MsgKind.Warn: return Color.FromArgb(230, 150, 40);
                case MsgKind.Error: return Color.FromArgb(214, 72, 64);
                case MsgKind.Question: return Color.FromArgb(90, 110, 170);
                default: return Color.FromArgb(47, 111, 187);
            }
        }

        private void DrawBadge(Graphics g, Color c, int x, int y, int d)
        {
            using (var br = new SolidBrush(c))
                g.FillEllipse(br, x, y, d, d);
            string glyph;
            switch (kind)
            {
                case MsgKind.Success: glyph = "✓"; break;
                case MsgKind.Warn: glyph = "!"; break;
                case MsgKind.Error: glyph = "×"; break;
                case MsgKind.Question: glyph = "?"; break;
                default: glyph = "i"; break;
            }
            using (var f = new Font("Segoe UI", 18F, FontStyle.Bold))
            using (var br = new SolidBrush(Color.White))
            {
                var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
                g.DrawString(glyph, f, br, new RectangleF(x, y, d, d), sf);
            }
        }

        private static GraphicsPath RoundRect(int x, int y, int w, int h, int r)
        {
            var gp = new GraphicsPath();
            gp.AddArc(x, y, r, r, 180, 90);
            gp.AddArc(x + w - r, y, r, r, 270, 90);
            gp.AddArc(x + w - r, y + h - r, r, r, 0, 90);
            gp.AddArc(x, y + h - r, r, r, 90, 90);
            gp.CloseFigure();
            return gp;
        }

        private static string Ellipsis(string s, Graphics g, Font f, float max)
        {
            if (string.IsNullOrEmpty(s)) return s;
            if (g.MeasureString(s, f).Width <= max) return s;
            var t = s;
            while (t.Length > 1 && g.MeasureString(t + "…", f).Width > max)
                t = t.Substring(0, t.Length - 1);
            return t + "…";
        }

        // 无边框窗体顶部可拖动
        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            const int WM_NCHITTEST = 0x84, HTCLIENT = 1, HTCAPTION = 2;
            if (m.Msg == WM_NCHITTEST && (int)m.Result == HTCLIENT)
            {
                Point p = PointToClient(Cursor.Position);
                if (p.Y >= 0 && p.Y < HeaderH && p.X < Width - 48)
                    m.Result = (IntPtr)HTCAPTION;
            }
        }
    }

    /// <summary>
    /// 统一卡片风格的「宿主窗体」：给需要放自定义控件的窗口（如数据中心设置）用。
    /// 与 NiceDialog 同一套视觉：圆角白卡片、顶部色条、圆形图标、扁平按钮。
    /// </summary>
    public sealed class NiceHost : Form
    {
        private const int HeaderH = 54;
        private const int FooterH = 62;
        private const int Radius = 12;
        public Panel Body { get; private set; }
        private Panel footer;
        private readonly string titleText;
        private readonly Color accent;
        private int btnRight;

        public NiceHost(string title, int width, int height, Color accent)
        {
            this.titleText = title;
            this.accent = accent;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;
            BackColor = Color.White;
            ClientSize = new Size(width, height);
            Font = new Font("Microsoft YaHei", 9F);
            DoubleBuffered = true;
            KeyPreview = true;

            // 内缩 1px，避免子面板遮住窗体的圆角边框线
            Body = new Panel
            {
                Location = new Point(1, HeaderH),
                Size = new Size(width - 2, height - HeaderH - FooterH),
                BackColor = Color.White
            };
            footer = new Panel
            {
                Location = new Point(1, height - FooterH + 1),
                Size = new Size(width - 2, FooterH - 2),
                BackColor = Color.FromArgb(249, 251, 254)
            };
            Controls.Add(Body);
            Controls.Add(footer);

            var close = new Label
            {
                Text = "×", Size = new Size(30, 30),
                Location = new Point(width - 40, 12),
                Font = new Font("Microsoft YaHei", 15F),
                ForeColor = Color.FromArgb(150, 160, 175),
                Cursor = Cursors.Hand, TextAlign = ContentAlignment.MiddleCenter
            };
            close.Click += (a, e) => { DialogResult = DialogResult.Cancel; Close(); };
            Controls.Add(close);

            btnRight = width - 22;
            KeyDown += (a, e) =>
            {
                if (e.KeyCode == Keys.Escape) { DialogResult = DialogResult.Cancel; Close(); }
            };
        }

        // 从右往左排按钮：先加的靠右（主按钮先加）
        public Button AddFooterButton(string text, bool primary, DialogResult result)
        {
            int bw = Math.Max(primary ? 92 : 84,
                TextRenderer.MeasureText(text, new Font("Microsoft YaHei", 9F)).Width + 22);
            var b = new Button
            {
                Text = text,
                Size = new Size(bw, 34),
                Location = new Point(btnRight - bw, (FooterH - 34) / 2),
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Microsoft YaHei", 9F),
                Cursor = Cursors.Hand,
                DialogResult = result
            };
            b.FlatAppearance.BorderSize = 0;
            if (primary)
            {
                b.BackColor = Color.FromArgb(47, 111, 187);
                b.ForeColor = Color.White;
                b.FlatAppearance.MouseOverBackColor = Color.FromArgb(37, 94, 165);
                b.FlatAppearance.MouseDownBackColor = Color.FromArgb(28, 80, 146);
            }
            else
            {
                b.BackColor = Color.FromArgb(243, 246, 250);
                b.ForeColor = Color.FromArgb(70, 82, 98);
                b.FlatAppearance.MouseOverBackColor = Color.FromArgb(230, 236, 244);
                b.FlatAppearance.MouseDownBackColor = Color.FromArgb(218, 226, 237);
            }
            footer.Controls.Add(b);
            btnRight -= bw + 10;
            return b;
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            try
            {
                using (var gp = new GraphicsPath())
                {
                    gp.AddArc(0, 0, Radius, Radius, 180, 90);
                    gp.AddArc(Width - Radius, 0, Radius, Radius, 270, 90);
                    gp.AddArc(Width - Radius, Height - Radius, Radius, Radius, 0, 90);
                    gp.AddArc(0, Height - Radius, Radius, Radius, 90, 90);
                    gp.CloseFigure();
                    Region = new Region(gp);
                }
            }
            catch { }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var br = new SolidBrush(accent)) g.FillRectangle(br, 0, 0, Width, 4);
            // 图标整体上移到标题区内，避免被 Body 面板盖住形成「半圆」
            using (var br = new SolidBrush(accent)) g.FillEllipse(br, 22, 12, 40, 40);
            using (var f = new Font("Segoe UI", 18F, FontStyle.Bold))
            using (var br = new SolidBrush(Color.White))
            {
                var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
                g.DrawString("i", f, br, new RectangleF(22, 12, 40, 40), sf);
            }
            using (var f = new Font("Microsoft YaHei", 13F, FontStyle.Bold))
            using (var br = new SolidBrush(Color.FromArgb(35, 45, 60)))
                g.DrawString(titleText, f, br, 76, 24);
            using (var pen = new Pen(Color.FromArgb(214, 222, 233)))
            {
                var r = new Rectangle(0, 0, Width - 1, Height - 1);
                using (var gp = new GraphicsPath())
                {
                    gp.AddArc(r.Left, r.Top, Radius, Radius, 180, 90);
                    gp.AddArc(r.Right - Radius, r.Top, Radius, Radius, 270, 90);
                    gp.AddArc(r.Right - Radius, r.Bottom - Radius, Radius, Radius, 0, 90);
                    gp.AddArc(r.Left, r.Bottom - Radius, Radius, Radius, 90, 90);
                    gp.CloseFigure();
                    g.DrawPath(pen, gp);
                }
            }
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            const int WM_NCHITTEST = 0x84, HTCLIENT = 1, HTCAPTION = 2;
            if (m.Msg == WM_NCHITTEST && (int)m.Result == HTCLIENT)
            {
                Point p = PointToClient(Cursor.Position);
                if (p.Y >= 0 && p.Y < HeaderH && p.X < Width - 48)
                    m.Result = (IntPtr)HTCAPTION;
            }
        }
    }

    public static class Ui
    {
        private static DialogResult Show(IWin32Window owner, string title, string message,
            MsgKind kind, string detail, string detailSub, NiceButtonSpec[] buttons, int width, int height)
        {
            try
            {
                using (var d = new NiceDialog(title, message, kind, detail, detailSub, buttons, width, height))
                {
                    if (owner == null) d.StartPosition = FormStartPosition.CenterScreen;
                    return d.ShowDialog(owner);
                }
            }
            catch { return DialogResult.None; }
        }

        private static NiceButtonSpec OK = new NiceButtonSpec("知道了", DialogResult.OK, true);

        public static void Info(IWin32Window owner, string title, string message)
        { Show(owner, title, message, MsgKind.Info, null, null, new[] { OK }, 430, 164); }

        public static void Success(IWin32Window owner, string title, string message)
        { Show(owner, title, message, MsgKind.Success, null, null, new[] { OK }, 430, 164); }

        public static void Warn(IWin32Window owner, string title, string message)
        { Show(owner, title, message, MsgKind.Warn, null, null, new[] { OK }, 430, 164); }

        public static void Error(IWin32Window owner, string title, string message)
        { Show(owner, title, message, MsgKind.Error, null, null, new[] { OK }, 450, 176); }

        public static DialogResult Confirm(IWin32Window owner, string title, string message, bool defaultNo)
        {
            var yes = new NiceButtonSpec("确定", DialogResult.Yes, !defaultNo);
            var no = new NiceButtonSpec("取消", DialogResult.No, defaultNo);
            return Show(owner, title, message, MsgKind.Question, null, null,
                new[] { no, yes }, 430, 168);
        }

        // 导出完成：文件名只显示一次，路径灰色小字，不选中文本
        public static void ExportDone(IWin32Window owner, string path)
        {
            string name = Path.GetFileName(path);
            string dir = Path.GetDirectoryName(path);
            var btnFolder = new NiceButtonSpec("打开所在文件夹", DialogResult.None, false, () =>
            { try { System.Diagnostics.Process.Start("explorer.exe", "/select,\"" + path + "\""); } catch { } });
            var btnOpen = new NiceButtonSpec("打开文件", DialogResult.None, false, () =>
            { try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(path) { UseShellExecute = true }); } catch { } });
            var btnClose = new NiceButtonSpec("关闭", DialogResult.OK, true);
            Show(owner, "导出完成", "文件已保存到数据中心对应文件夹", MsgKind.Success,
                name, dir, new[] { btnFolder, btnOpen, btnClose }, 540, 214);
        }
    }
}
