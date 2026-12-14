// AihubWorker: installs the aihub worker on a friend's PC and sits next to the clock.
//   AihubWorker.exe                      set up, or (once installed) the icon next to the clock
//   --dir <folder>                       another install folder (default %LOCALAPPDATA%\aihub-worker)
//   --install --quiet [--autostart]      install without windows; what happened is in <dir>\install.log
//   --uninstall --quiet                  remove without questions
//   --update --quiet                     start installing a newer signed release, if there is one (the outcome is in install.log)
//   --apply                              used by the updater: install this exe over the one in --dir
//   --show                               open the window at once
using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace AihubWorker
{
    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool Has(string f) => args.Contains(f, StringComparer.OrdinalIgnoreCase);
            var i = Array.FindIndex(args, a => a.Equals("--dir", StringComparison.OrdinalIgnoreCase));
            var self = Path.GetDirectoryName(Application.ExecutablePath);
            // started from an install folder, that folder is the one meant
            var dir = i >= 0 && i + 1 < args.Length ? Path.GetFullPath(args[i + 1])
                : File.Exists(Path.Combine(self, Install.Marker)) ? self
                : Install.DefaultDir;
            var install = new Install(dir);
            var quiet = Has("--quiet");

            try
            {
                if (Has("--uninstall"))
                {
                    if (!quiet && MessageBox.Show("Scot worker-ul de pe acest PC, cu tot cu prietenii acceptați și jurnalul?", "AihubWorker",
                        MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 1;
                    install.Uninstall();
                    if (!quiet) MessageBox.Show("Gata, a fost scos.", "AihubWorker");
                    return 0;
                }
                if (Has("--apply"))
                {
                    if (Updater.Apply(install)) return 0;
                    if (!quiet) MessageBox.Show("Actualizarea nu a mers; am revenit la versiunea dinainte. Detalii în install.log.", "AihubWorker", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return 3;
                }
                if (Has("--update") && quiet)
                {
                    var release = Updater.Check(install);
                    if (release == null) { install.Note("no newer release"); return 0; }
                    // not waited for: this file is one of those being replaced
                    Updater.Start(install, release, true).Dispose();
                    return 0;
                }
                if (Has("--install") && quiet)
                {
                    install.Run(Has("--autostart"), line => install.Note(line));
                    return 0;
                }
                if (Has("--install") || !install.IsInstalled || !Same(install.Exe, Application.ExecutablePath))
                {
                    using var setup = new SetupForm(install);
                    Application.Run(setup);
                    if (!setup.Installed) return 1;
                    System.Diagnostics.Process.Start(install.Exe, $"--dir \"{dir}\" --show");
                    return 0;
                }
                using var one = new Mutex(true, install.Name("run"), out var first);
                if (!first)
                {
                    // the one already running opens its window
                    if (EventWaitHandle.TryOpenExisting(install.Name("show"), out var show)) show.Set();
                    return 0;
                }
                Application.Run(new Tray(install, Has("--show")));
                return 0;
            }
            catch (Exception e)
            {
                // nothing is written into a folder that is not ours
                try
                {
                    if (File.Exists(Path.Combine(dir, Install.Marker))) install.Note("error: " + e.Message);
                    else File.AppendAllText(Path.Combine(Path.GetTempPath(), "AihubWorker-install.log"), DateTime.Now.ToString("s") + " " + e.Message + Environment.NewLine);
                }
                catch { }
                if (!quiet) MessageBox.Show(e.Message, "AihubWorker", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 2;
            }
        }

        static bool Same(string a, string b) => string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);
    }
}
