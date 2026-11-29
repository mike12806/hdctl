-- Push only outages by default: something down or unreachable is critical
-- (an endpoint or Kuma monitor down, the lab or a group, a Proxmox guest that
-- should be running, the gateway or a switch, the WAN or internet, an invalid
-- certificate, a critical Alertmanager alert). Warnings and info are still
-- recorded, shown on the page and counted by the "is anything broken" light;
-- they're just not pushed. A new device starts here too (devices.ts), and each
-- can take warnings again from the Notifications page's Settings tab.
UPDATE push_subscriptions SET min_severity = 'critical';
