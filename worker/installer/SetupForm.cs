// The first window: what will be put where, and the install.
using System;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AihubWorker
{
    class SetupForm : Form
    {
        public bool Installed { get; private set; }

        public SetupForm(Install install)
        {
            Text = "AihubWorker " + Install.Version + " – instalare";
            Font = new Font("Segoe UI", 9F);
            AutoScaleMode = AutoScaleMode.Font;
            ClientSize = new Size(520, 340);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;

            var what = new Label
            {
                Location = new Point(16, 14), Size = new Size(488, 130),
                Text = "Se instalează doar pentru tine, fără drepturi de administrator, în:\r\n" + install.Dir +
                    "\r\n\r\n• worker-ul aihub și Node.js " + Install.NodeVersion + " (descărcat de pe nodejs.org)\r\n" +
                    "• o scurtătură în meniul Start\r\n\r\n" +
                    "Nimeni nu poate folosi PC-ul până nu accepți tu cererea lui. La prima pornire, Windows poate întreba " +
                    "de firewall pentru Node.js: alege „Permite” (ascultă numai pe adresa Tailscale).",
            };
            var auto = new CheckBox { Text = "Pornește odată cu Windows", Location = new Point(16, 152), AutoSize = true, Checked = install.IsInstalled && install.Autostart };
            var log = new TextBox { Location = new Point(16, 184), Size = new Size(488, 108), Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical };
            var go = new Button { Text = install.IsInstalled ? "Reinstalează" : "Instalează", Location = new Point(318, 302), Size = new Size(104, 28) };
            var cancel = new Button { Text = "Renunță", Location = new Point(428, 302), Size = new Size(76, 28) };
            cancel.Click += (s, e) => Close();
            go.Click += async (s, e) =>
            {
                go.Enabled = cancel.Enabled = auto.Enabled = false;
                Action<string> say = line => BeginInvoke((Action)(() => log.AppendText(line + "\r\n")));
                try
                {
                    var autostart = auto.Checked;
                    await Task.Run(() => install.Run(autostart, say));
                    Installed = true;
                    Close();
                }
                catch (Exception error)
                {
                    log.AppendText("Nu a mers: " + error.Message + "\r\n");
                    go.Enabled = cancel.Enabled = auto.Enabled = true;
                }
            };
            Controls.AddRange(new Control[] { what, auto, log, go, cancel });
            AcceptButton = go;
            CancelButton = cancel;
        }
    }
}
