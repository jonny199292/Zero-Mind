// The worker itself (Node.js), started hidden and stopped with everything it started, and the calls to it:
// its command line, and the owner's door it opens on 127.0.0.1 (data\admin.json).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

namespace AihubWorker
{
    class CliResult { public bool Ok; public string Text; }

    class Worker : IDisposable
    {
        readonly Install install;
        Process process;
        IntPtr job = IntPtr.Zero;
        readonly Queue<string> said = new Queue<string>();

        public Worker(Install install) { this.install = install; }

        public bool Running => process != null && !process.HasExited;
        public string LastWords { get { lock (said) return string.Join(Environment.NewLine, said.ToArray()); } }

        static ProcessStartInfo Node(Install install, IEnumerable<string> args)
        {
            var all = new[] { install.Script }.Concat(args).Concat(new[] { "--config", install.Config });
            var info = new ProcessStartInfo(install.NodeExe, string.Join(" ", all.Select(Quote)))
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8, WorkingDirectory = install.Dir,
            };
            // everything it writes and fetches stays in the install folder
            info.EnvironmentVariables["AIHUB_HOME"] = install.Data;
            return info;
        }

        // Windows command line rules: backslashes before a quote are doubled
        static string Quote(string a)
        {
            var b = new StringBuilder("\"");
            var slashes = 0;
            foreach (var c in a)
            {
                if (c == '\\') { slashes++; continue; }
                b.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c);
                slashes = 0;
            }
            return b.Append('\\', slashes * 2).Append('"').ToString();
        }

        /// <summary>One `aihub-worker` command; blocks until it ends.</summary>
        public static CliResult Cli(Install install, params string[] args)
        {
            using var p = Process.Start(Node(install, args));
            var err = p.StandardError.ReadToEndAsync();
            var text = p.StandardOutput.ReadToEnd();
            p.WaitForExit();
            return new CliResult { Ok = p.ExitCode == 0, Text = (p.ExitCode == 0 ? text : err.Result + text).Trim() };
        }

        public void Start()
        {
            if (Running || !File.Exists(install.Config)) return;
            Stop();
            lock (said) said.Clear();
            process = new Process { StartInfo = Node(install, new[] { "start" }) };
            DataReceivedEventHandler take = (s, e) =>
            {
                if (e.Data == null) return;
                lock (said) { said.Enqueue(e.Data); while (said.Count > 30) said.Dequeue(); }
            };
            process.OutputDataReceived += take;
            process.ErrorDataReceived += take;
            process.Start();
            // what it starts (rpc-server, Blender) ends with it, also if this program is killed
            job = Job.Create();
            Job.AssignProcessToJobObject(job, process.Handle);
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
        }

        public void Stop()
        {
            if (job != IntPtr.Zero) { Job.CloseHandle(job); job = IntPtr.Zero; }
            if (process != null)
            {
                try { process.WaitForExit(5000); } catch (InvalidOperationException) { }
                process.Dispose();
                process = null;
            }
        }

        public void Dispose() => Stop();

        /// <summary>A call through the owner's door. Throws with what the worker said.</summary>
        public Dictionary<string, object> Ask(string method, string route, object body = null)
        {
            var json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
            var door = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(install.Data, "admin.json")));
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + Convert.ToInt32(door["port"]) + route);
            req.Method = method;
            req.Proxy = null;
            req.Timeout = 4000;
            req.Headers["Authorization"] = "Bearer " + door["token"];
            if (method == "POST")
            {
                var bytes = Encoding.UTF8.GetBytes(json.Serialize(body ?? new Dictionary<string, object>()));
                req.ContentType = "application/json";
                req.ContentLength = bytes.Length;
                using var s = req.GetRequestStream();
                s.Write(bytes, 0, bytes.Length);
            }
            try
            {
                using var res = req.GetResponse();
                using var r = new StreamReader(res.GetResponseStream(), Encoding.UTF8);
                return json.Deserialize<Dictionary<string, object>>(r.ReadToEnd());
            }
            catch (WebException e) when (e.Response != null)
            {
                using var r = new StreamReader(e.Response.GetResponseStream(), Encoding.UTF8);
                var said = json.Deserialize<Dictionary<string, object>>(r.ReadToEnd());
                throw new InvalidOperationException(said != null && said.ContainsKey("error") ? said["error"].ToString() : e.Message);
            }
        }
    }

    /// <summary>A Windows job object: closing it ends every process in it.</summary>
    static class Job
    {
        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
        [StructLayout(LayoutKind.Sequential)]
        struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
        [StructLayout(LayoutKind.Sequential)]
        struct ExtendedLimits { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int length);
        [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);

        public static IntPtr Create()
        {
            var job = CreateJobObject(IntPtr.Zero, null);
            var limits = new ExtendedLimits { Basic = new BasicLimits { LimitFlags = 0x2000 } }; // kill on job close
            SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits)));
            return job;
        }
    }
}
