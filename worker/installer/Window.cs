using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace AihubWorker
{
    class Window : Form
    {
        readonly Install install;
        readonly Tray tray;
        readonly Label status = new Label { AutoEllipsis = true, Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft };
        readonly Button pause = new Button { Text = "Pauză", Dock = DockStyle.Right, Width = 90 };
        readonly Button invite = new Button { Text = "Am o invitație", Dock = DockStyle.Right, Width = 120, Visible = false };
        readonly Button update = new Button { Dock = DockStyle.Right, Width = 150, Visible = false };
        readonly CheckBox auto = Box("Actualizează singur (fără să întrebe)");
        readonly Button tailscale = new Button { Text = "Instalează Tailscale", Dock = DockStyle.Right, Width = 140, Visible = false };
        readonly TabControl tabs = new TabControl { Dock = DockStyle.Fill };
        readonly ListView requests = Table("Cod", 70, "PC", 150, "Cont Tailscale", 220, "Adresă", 110);
        readonly ListView friends = Table("PC", 180, "Cont Tailscale", 240, "De la", 110);
        readonly CheckBox gpu = Box("Placa video, pentru modele de limbaj (llama.cpp)");
        readonly CheckBox blender = Box("Randări Blender");
        readonly CheckBox comfy = Box("ComfyUI");
        readonly CheckBox autostart = Box("Pornește odată cu Windows");
        readonly Label gpuNote = Note(), blenderNote = Note(), comfyNote = Note();
        readonly TextBox log = new TextBox { Dock = DockStyle.Fill, Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Both, WordWrap = false, BackColor = SystemColors.Window };
        bool reading;

        public Window(Install install, Tray tray)
        {
            this.install = install;
            this.tray = tray;
            Text = "AihubWorker " + Install.Version;
            Font = new Font("Segoe UI", 9F);
            AutoScaleMode = AutoScaleMode.Font;
            ClientSize = new Size(620, 430);
            MinimumSize = new Size(560, 440);
            StartPosition = FormStartPosition.CenterScreen;

            var top = new Panel { Dock = DockStyle.Top, Height = 40, Padding = new Padding(8, 6, 8, 6) };
            top.Controls.AddRange(new Control[] { status, tailscale, invite, update, pause });
            invite.Click += (s, e) => AskInvite();
            update.Click += (s, e) => tray.ApplyUpdate(true);
            pause.Click += (s, e) => tray.TogglePause();
            tailscale.Click += (s, e) => tray.Try(() => Process.Start(new ProcessStartInfo("winget.exe", "install --id Tailscale.Tailscale -e") { UseShellExecute = true }));

            var accept = Action("Accept", () => Picked(requests, r =>
            {
                if (MessageBox.Show(this, "Codul " + r["code"] + " e același cu cel pe care îl vede " + r["name"] + "?\r\n\r\n" +
                    "Acceptă numai dacă da. Va putea folosi ce ai bifat la „Ce ofer”.", "Accept", MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
                    tray.Worker.Ask("POST", "/accept", new { id = r["id"] });
            }));
            var refuse = Action("Refuz", () => Picked(requests, r => tray.Worker.Ask("POST", "/refuse", new { id = r["id"] })));
            var revoke = Action("Revocă", () => Picked(friends, p =>
            {
                if (MessageBox.Show(this, "Scoți " + p["name"] + "? Nu mai poate folosi PC-ul tău.", "Revocă", MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
                    tray.Worker.Ask("POST", "/revoke", new { id = p["id"] });
            }));

            tabs.TabPages.Add(Page("Cereri", requests, accept, refuse));
            tabs.TabPages.Add(Page("Prieteni", friends, revoke));
            tabs.TabPages.Add(Offer());
            tabs.TabPages.Add(Page("Jurnal", log, Action("Deschide folderul", () => Process.Start("explorer.exe", "\"" + install.Data + "\""))));

            Controls.Add(tabs);
            Controls.Add(top);
        }

        public int Tab { set => tabs.SelectedIndex = value; }

        public void Offer(string version)
        {
            update.Visible = version != null;
            update.Text = "Actualizează la " + version;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // closing the window leaves the icon and the worker running
            if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); }
            base.OnFormClosing(e);
        }

        void AskInvite()
        {
            using var d = new Form
            {
                Text = "Invitație", Font = Font, ClientSize = new Size(460, 120), FormBorderStyle = FormBorderStyle.FixedDialog,
                StartPosition = FormStartPosition.CenterParent, MaximizeBox = false, MinimizeBox = false,
            };
            var label = new Label { Text = "Lipește invitația primită (tskey-auth-…). Intri în rețeaua celui care ți-a trimis-o.", Location = new Point(14, 12), Size = new Size(432, 34) };
            var key = new TextBox { Location = new Point(14, 50), Size = new Size(432, 24), UseSystemPasswordChar = true };
            var ok = new Button { Text = "Intră", Location = new Point(274, 84), Size = new Size(84, 26), DialogResult = DialogResult.OK };
            var no = new Button { Text = "Renunță", Location = new Point(362, 84), Size = new Size(84, 26), DialogResult = DialogResult.Cancel };
            d.Controls.AddRange(new Control[] { label, key, ok, no });
            d.AcceptButton = ok;
            d.CancelButton = no;
            if (d.ShowDialog(this) == DialogResult.OK) tray.UseInvite(key.Text);
        }

        public void Status(string line, bool tailscaleMissing, bool disconnected, bool up, bool paused)
        {
            invite.Visible = disconnected;
            status.Text = line;
            tailscale.Visible = tailscaleMissing;
            pause.Enabled = up;
            pause.Text = paused ? "Reia" : "Pauză";
        }

        public void Fill(List<Dictionary<string, object>> asked, List<Dictionary<string, object>> peers, List<Dictionary<string, object>> lines)
        {
            Rows(requests, asked, r => new[] { "" + r["code"], "" + r["name"], "" + r["login"], "" + r["ip"] });
            Rows(friends, peers, p => new[] { "" + p["name"], "" + p["login"], Day("" + p["paired"]) });
            var text = string.Join("\r\n", Enumerable.Reverse(lines).Select(l =>
                Day("" + l["ts"], true) + "  " + l["type"] + "  " + (l.ContainsKey("login") ? l["login"] + ": " : "") + l["text"]));
            if (log.Text != text) log.Text = text;
        }

        static string Day(string iso, bool time = false) =>
            DateTime.TryParse(iso, null, System.Globalization.DateTimeStyles.RoundtripKind, out var t) ? t.ToLocalTime().ToString(time ? "yyyy-MM-dd HH:mm:ss" : "yyyy-MM-dd") : iso;

        // ---- what is offered: read and changed with `aihub-worker offer`
        public async void ReadOffers()
        {
            autostart.Enabled = true;
            reading = true;
            autostart.Checked = install.Autostart;
            auto.Checked = tray.AutoUpdate;
            auto.Visible = Updater.Possible(install);
            reading = false;
            if (!File.Exists(install.Config)) { gpu.Enabled = blender.Enabled = comfy.Enabled = false; return; }
            var r = await Task.Run(() => Worker.Cli(install, "offer", "--json"));
            if (r.Ok) Show(r.Text);
        }

        void Show(string json)
        {
            var s = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
            reading = true;
            gpu.Checked = (bool)s["gpu"];
            gpuNote.Text = "Ce ai aici poate fi folosit de orice dispozitiv din rețeaua ta Tailscale, nu doar de cei acceptați." +
                ((bool)s["gpuInstalled"] ? "" : " Se descarcă llama.cpp la prima bifare.");
            blender.Checked = s["blender"] != null;
            blenderNote.Text = s["blender"] as string ?? (s["blenderFound"] != null ? "Găsit: " + s["blenderFound"] : "Blender nu a fost găsit; la bifare alegi blender.exe.");
            comfy.Checked = s["comfy"] != null;
            comfyNote.Text = s["comfy"] as string ?? "La bifare alegi folderul ComfyUI. Trebuie să fie pornit, pe 127.0.0.1:8188.";
            gpu.Enabled = blender.Enabled = comfy.Enabled = true;
            blender.Tag = s["blenderFound"];
            reading = false;
        }

        async void Change(string what, CheckBox box, Label note)
        {
            if (reading) return;
            var args = new List<string> { "offer", what, box.Checked ? "on" : "off" };
            string path = null;
            if (box.Checked && what == "comfy")
            {
                using var d = new FolderBrowserDialog { Description = "Folderul ComfyUI (cel cu „input” și „output”)" };
                if (d.ShowDialog(this) != DialogResult.OK) { ReadOffers(); return; }
                path = d.SelectedPath;
            }
            if (box.Checked && what == "blender" && box.Tag == null)
            {
                using var d = new OpenFileDialog { Filter = "blender.exe|blender.exe" };
                if (d.ShowDialog(this) != DialogResult.OK) { ReadOffers(); return; }
                path = d.FileName;
            }
            if (path != null) args.AddRange(new[] { "--path", path });
            gpu.Enabled = blender.Enabled = comfy.Enabled = false;
            note.Text = what == "gpu" && box.Checked ? "Pregătesc (prima dată se descarcă llama.cpp)…" : "Salvez…";
            args.Add("--json");
            var r = await Task.Run(() => Worker.Cli(install, args.ToArray()));
            if (r.Ok)
            {
                Show(r.Text.Split('\n').Last());
                tray.Restart();
            }
            else
            {
                MessageBox.Show(this, r.Text, "AihubWorker", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                ReadOffers();
            }
        }

        TabPage Offer()
        {
            var page = new TabPage("Ce ofer");
            var y = 12;
            foreach (var (box, note) in new[] { (gpu, gpuNote), (blender, blenderNote), (comfy, comfyNote) })
            {
                box.Location = new Point(14, y);
                note.Location = new Point(34, y + 24);
                page.Controls.Add(box);
                page.Controls.Add(note);
                y += 74;
            }
            gpu.CheckedChanged += (s, e) => Change("gpu", gpu, gpuNote);
            blender.CheckedChanged += (s, e) => Change("blender", blender, blenderNote);
            comfy.CheckedChanged += (s, e) => Change("comfy", comfy, comfyNote);
            autostart.Location = new Point(14, y + 6);
            autostart.CheckedChanged += (s, e) => { if (!reading) tray.Try(() => install.Autostart = autostart.Checked); };
            auto.Location = new Point(14, y + 30);
            auto.CheckedChanged += (s, e) => { if (!reading) tray.Try(() => tray.AutoUpdate = auto.Checked); };
            page.Controls.Add(auto);
            var remove = new Button { Text = "Dezinstalează…", Location = new Point(14, y + 62), Size = new Size(130, 28) };
            remove.Click += (s, e) =>
            {
                if (MessageBox.Show(this, "Scot worker-ul de pe acest PC, cu tot cu prietenii acceptați și jurnalul?", "Dezinstalare",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
                // a second copy of the program removes the folder once this one has closed
                Process.Start(install.Exe, "--uninstall --quiet --dir \"" + install.Dir + "\"");
            };
            page.Controls.Add(autostart);
            page.Controls.Add(remove);
            return page;
        }

        void Picked(ListView list, Action<Dictionary<string, object>> act)
        {
            if (list.SelectedItems.Count == 0) { MessageBox.Show(this, "Alege întâi un rând.", "AihubWorker"); return; }
            var row = (Dictionary<string, object>)list.SelectedItems[0].Tag;
            tray.Try(() => act(row));
        }

        static CheckBox Box(string text) => new CheckBox { Text = text, AutoSize = true };
        static Label Note() => new Label { Size = new Size(550, 40), ForeColor = SystemColors.GrayText };
        static Button Action(string text, Action act)
        {
            var b = new Button { Text = text, AutoSize = true, Height = 28 };
            b.Click += (s, e) => act();
            return b;
        }

        static ListView Table(params object[] columns)
        {
            var v = new ListView { Dock = DockStyle.Fill, View = View.Details, FullRowSelect = true, MultiSelect = false, HideSelection = false };
            for (var i = 0; i < columns.Length; i += 2) v.Columns.Add((string)columns[i], (int)columns[i + 1]);
            return v;
        }

        // rows are replaced only when something changed, so a selection stays
        static void Rows(ListView list, List<Dictionary<string, object>> data, Func<Dictionary<string, object>, string[]> cells)
        {
            var next = data.Select(d => (Data: d, Cells: cells(d))).ToList();
            var same = next.Count == list.Items.Count && next.Select((n, i) => (string)((Dictionary<string, object>)list.Items[i].Tag)["id"] == (string)n.Data["id"]).All(x => x);
            if (same) return;
            list.BeginUpdate();
            list.Items.Clear();
            foreach (var n in next) list.Items.Add(new ListViewItem(n.Cells) { Tag = n.Data });
            list.EndUpdate();
        }

        static TabPage Page(string title, Control main, params Button[] buttons)
        {
            var page = new TabPage(title) { Padding = new Padding(6) };
            var bar = new FlowLayoutPanel { Dock = DockStyle.Bottom, Height = 38, Padding = new Padding(0, 6, 0, 0) };
            bar.Controls.AddRange(buttons);
            page.Controls.Add(main);
            page.Controls.Add(bar);
            return page;
        }
    }
}
