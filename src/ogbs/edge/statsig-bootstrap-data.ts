import crypto from "node:crypto";

/**
 * Official 32-bit unsigned `djb2` hash used by `@statsig/js-client` when `hash_used === "djb2"`.
 */
export function statsigDjb2Hash(input: string): string {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) {
    h = ((h << 5) - h + input.charCodeAt(i)) | 0;
  }
  return String(h >>> 0);
}

export const STATSIG_KILL_SWITCH_GATE_NAMES: readonly string[] = Object.freeze([
  "sand_system_proxy_auto_kill_switch",
  "sand_desktop_voice_mic_recovery_kill_switch",
  "sand_forever_box_defer_read_failure_kill_switch",
  "sand_forever_box_release_suppressed_handoff_kill_switch",
  "sand_send_journal_retire_confirmed_echo_kill_switch",
  "sand_additional_usage_tray_recovery_kill_switch",
  "sand_menu_update_check_banner_kill_switch",
  "sand_onboarding_attribution_survey_kill_switch",
  "sand_onboarding_role_survey_kill_switch",
  "sand_desktop_voice_connect_redial_kill_switch",
  "sand_voice_call_sleep_redial_kill_switch",
  "grok_bot_library_contributor_pages_kill_switch",
  "grok_bot_library_older_history_sentinel_kill_switch",
  "grok_bot_library_orders_archive_kill_switch",
  "grok_bot_library_pinned_filter_kill_switch",
  "grok_bot_library_page_pin_kill_switch",
  "sand_store_put_timeout_fallback_kill_switch",
  "sand_store_upload_monotonic_expiry_kill_switch",
  "sand_dictation_audio_context_prewarm_kill_switch",
  "sand_bot_scoped_custom_mcp_detail_kill_switch",
  "sand_oauth_handoff_retire_on_complete_kill_switch",
  "sand_composer_voice_call_post_send_hold_kill_switch",
  "sand_desktop_handoff_preview_cover_kill_switch",
]);

/**
 * Sanitized baseline feature gates aligned 1:1 with Grok Bot 1.17.0 (`@statsig/js-client` `djb2`),
 * activating live bot avatar motion states (blink, perk, nod, pointer/composer gaze tracking),
 * Roster V2 sidebar (`setMarkGaze` + pinned active bot), desktop MCP stdio, and keeping foreground
 * animation unparked (`sand_desktop_present_park: false`) with all `*_kill_switch` gates `false`.
 */
export const DEFAULT_STATSIG_FEATURE_GATES: Readonly<Record<string, boolean>> = Object.freeze({
  "sand_desktop_away_park": true,
  "sand_desktop_present_park": false,
  "sand_desktop_shared_browser": false,
  "sand_desktop_stl_preview": true,
  "sand_mcp_apps": true,
  "sand_enable_page_ask_stack": false,
  "sand_enable_page_missing_connector": false,
  "sand_page_link_names": false,
  "sand_box_egress_tunnel": true,
  "sand_focus_staleness_catch_up": false,
  "sand_messages_tools": true,
  "grok_bot_imessage_shortcuts": false,
  "sand_enable_local_cua": true,
  "sand_mac_mail_drafts": false,
  "grok_bot_network_debugger": false,
  "sand_meeting_camera_follows_interactivity": false,
  "grok_bot_slack_sharing": true,
  "grok_bot_slack_channel_sharing": false,
  "grok_bot_team_integration_enabled": true,
  "grok_bot_teams_channel_enabled": true,
  "grok_bot_linear_dynamic_apps": false,
  "grok_bot_group_chats": false,
  "grok_bot_shared_group_chat_client": false,
  "sand_group_chats_read_only": false,
  "sand_group_chats_sunset_notice": false,
  "grok_bot_messaging": true,
  "grok_bot_messaging_multiple_numbers": true,
  "grok_bot_messaging_apple_id_email_label": false,
  "grok_bot_messaging_send_code_link": true,
  "grok_bot_messaging_imessage_prompt": false,
  "grok_bot_messaging_texting_card": false,
  "grok_bot_contacts_sync": false,
  "grok_bot_connected_apps_settings": false,
  "grok_bot_create_a_bot_dialog": false,
  "grok_bot_help_create_bot": false,
  "grok_bot_create_teammate": false,
  "grok_bot_mad_max": false,
  "grok_bot_promote_to_teammate": false,
  "grok_bot_teammate_usage": false,
  "grok_bot_team_bot_open_greeting": false,
  "grok_bot_pre_share_disclosure": false,
  "grok_bot_chat_primitives_disclosure": false,
  "grok_bot_pre_share_interruptive_modal": false,
  "grok_bot_share_name_conflict_check": false,
  "grok_bot_consistent_ia": true,
  "grok_bot_private_bot_own_skills": true,
  "grok_bot_connector_account_sheet": false,
  "grok_bot_hide_personal_slack_add": true,
  "grok_bot_skill_links_in_chat": true,
  "grok_bot_routine_mentions": false,
  "grok_build_bot_mentions": false,
  "grok_bot_agent_analytics_for_collaborators": false,
  "grok_bot_profile_tabs": false,
  "grok_bot_settings_page_parity": true,
  "grok_bot_library_tree": false,
  "grok_bot_skill_sources": false,
  "grok_bot_activity_feed": false,
  "grok_bot_library_open_in_panel": false,
  "grok_bot_library_writes": true,
  "grok_bot_details_settings_tab": false,
  "grok_bot_sidebar_v3": false,
  "grok_bot_update_cadence_setting": false,
  "grok_bot_skill_versions": false,
  "grok_bot_skill_diff_cards": false,
  "grok_bot_skill_files_agent_store": true,
  "grok_bot_connector_shared_space_allowlist": true,
  "grok_bot_team_bots_access_buckets": true,
  "grok_bot_access_grants_only": true,
  "grok_bot_external_grant_access": false,
  "grok_bot_documents_ui": false,
  "grok_bot_slides": false,
  "grok_bot_slides_sharing": false,
  "grok_bot_slides_google_inline": false,
  "grok_bot_stage_comment_mode": false,
  "grok_bot_full_view_stage": false,
  "grok_bot_project_open_item_pills": false,
  "grok_bot_media_viewer_swipe": false,
  "grok_bot_stage_inset_modal": false,
  "grok_bot_library_external_docs_ui": false,
  "grok_bot_library_orders_ui": true,
  "grok_bot_library_pins": true,
  "sand_enable_accent_theming": false,
  "sand_on_demand_settings": true,
  "sand_notification_sounds": false,
  "sand_notifications_enable_card": false,
  "sand_notification_permission_prompt": false,
  "sand_notification_permission_settings_row": true,
  "sand_appearance_picker_card": false,
  "sand_pointer_cursors_setting": false,
  "sand_client_pause": false,
  "sand_system_proxy_auto": false,
  "sand_system_proxy_auto_kill_switch": false,
  "sand_system_proxy_chromium": false,
  "sand_system_proxy_http2": false,
  "sand_team_agent_list_failure_backoff": true,
  "sand_sidebar_activity_recency": false,
  "sand_roster_v2": true,
  "sand_scheduled_computer_updates": false,
  "sand_voice_call": true,
  "sand_voice_call_overheard": false,
  "sand_desktop_voice_mic_recovery_kill_switch": false,
  "sand_voice_call_server_run": true,
  "sand_voice_call_server_run_transfer": true,
  "sand_voice_call_settings_for_teammates": false,
  "sand_voice_call_transfer": true,
  "sand_voice_call_transfer_by_bot_id": false,
  "open_github_pr_links_in_review_cursor": false,
  "sand_hide_slash_commands": true,
  "sand_hide_at_mentions": false,
  "sand_emoticon_to_emoji": false,
  "sand_auto_capitalize_bot_name": false,
  "sand_grok_main_agent": true,
  "sand_origin_pr_live_status": true,
  "sand_message_link_hover_cards": false,
  "grok_bot_message_permalinks": false,
  "sand_thread_origin_pill": true,
  "sand_tasks_page": false,
  "sand_grok_force_main_agent_selection": true,
  "grok_bot_agent_mail": true,
  "grok_bot_self_serve_deletion": true,
  "sand_pitman": true,
  "sand_pitman_v2": false,
  "sand_pitman_local": false,
  "sand_pitman_past_ui": false,
  "sand_desktop_spotlight": false,
  "sand_desktop_spotlight_mount": true,
  "sand_desktop_spotlight_admin_control": false,
  "sand_desktop_invite_card": true,
  "sand_desktop_braze_sdk": false,
  "grok_bot_apps": true,
  "grok_bot_spend_approval_passkey": false,
  "grok_bot_vault_cards": true,
  "grok_bot_vault_env_secrets": true,
  "grok_bot_payments_settings": true,
  "grok_bot_order_auto_approve_toggle_desktop": true,
  "grok_bot_purchase_auto_approve_all_currencies": false,
  "grok_bot_product_auto_buy_row_desktop": false,
  "grok_bot_stripe_link": true,
  "grok_bot_x_money_spend_challenge_desktop": false,
  "grok_bot_vault_chrome_import": false,
  "grok_connector_user_toggle": false,
  "grok_bot_secure_values_any_site": false,
  "grok_bot_mcp_connection_logs": false,
  "grok_bot_suite_connect_google": true,
  "grok_bot_suite_connect_google_desktop": true,
  "grok_bot_microsoft_365_hides_standalone": false,
  "grok_bot_hide_custom_connector_add": false,
  "grok_bot_plugin_zip_upload": false,
  "sand_pumpkin_2026": false,
  "sand_turkey_2026": false,
  "sand_snowflake_2026": true,
  "grok_bot_bonfire_resets": true,
  "grok_bot_usage_banner_redesign": true,
  "grok_bot_usage_warning_config_enabled": true,
  "grok_bot_one_tap_top_up_enabled": true,
  "sand_mcp_allow_reads": true,
  "sand_attention_pill": false,
  "grok_bot_attachment_commit_on_send": false,
  "grok_bot_desktop_remove_offline_phones": false,
  "rest_mcp_microsoft_account_type_choice": true,
  "rest_mcp_outlook_shared_mailbox": false,
  "grok_bot_connection_row_server": false,
  "grok_bot_tailnet_approval_hold_status": false,
  "grok_bot_tailnet_active_team_only": false,
  "grok_bot_tailnet_sign_in_in_app_window": false,
  "grok_bot_tailnet_settings_on_plugin_page": false,
  "grok_bot_desktop_signin_resume": true,
  "grok_bot_bonfire": true,
  "grok_bot_bonfire_account_menu": true,
  "grok_bot_bonfire_friends_list": true,
  "grok_bot_bonfire_share_card": true,
  "grok_bot_referral_credits": true,
  "sand_bot_suggestions": false,
  "grok_bot_sand_ui_map": true,
  "grok_bot_sand_ui_open": false,
  "grok_bot_sand_ui_act": false,
  "grok_bot_user_team_scope": false,
  "grok_bot_user_team_scope_ui": true,
  "grok_bot_personal_workspace_picker": false,
  "sand_shopping_try_on": true,
  "sand_shopping_seller_page": false,
  "sand_transcript_compositor_layer": false,
  "sand_forever_box_defer_read_failure_kill_switch": false,
  "sand_forever_box_release_suppressed_handoff_kill_switch": false,
  "sand_send_journal_retire_confirmed_echo_kill_switch": false,
  "sand_additional_usage_tray_recovery_kill_switch": false,
  "sand_menu_update_check_banner_kill_switch": false,
  "sand_team_limit_lifts_limit_tray": false,
  "sand_mobile_data_sharing_settings_enabled": true,
  "grok_bot_training_opt_in_usage_banner": false,
  "sand_holiday_2x_usage_card": true,
  "sand_easy_mode_solo_resize": false,
  "grok_bot_shopping_cart": true,
  "grok_bot_shopping_feed": false,
  "grok_bot_signed_product_photos": false,
  "grok_bot_event_movie_trailers": false,
  "grok_bot_places_google_details_desktop": true,
  "grok_bot_places_call_with_bot_desktop": false,
  "sand_car_rental_cards_v2": false,
  "sand_delivery_card_v2": false,
  "grok_bot_profile_automations": true,
  "grok_bot_nux_automations": false,
  "grok_bot_bot_owned_routines": false,
  "sand_onboarding_attribution_survey_kill_switch": false,
  "sand_onboarding_role_survey_kill_switch": false,
  "grok_bot_team_approved_dashboard": false,
  "grok_bot_desktop_free_user_upgrade_cta": false,
  "grok_bot_app_open_paywall": false,
  "grok_bot_app_open_paywall_paid_next_tier": false,
  "grok_bot_app_open_gift": false,
  "grok_bot_offer_aware_upsell_home": false,
  "grok_bot_offer_aware_upsell_settings": false,
  "grok_bot_offer_aware_upsell_usage_limit": false,
  "grok_bot_desktop_plan_standing_notices": true,
  "grok_bot_desktop_plan_notice_opens_renewal": false,
  "grok_bot_desktop_plan_notice_store_link": false,
  "grok_bot_avatar_motion_states": true,
  "grok_bot_dictation": false,
  "grok_bot_developer_mode": false,
  "grok_bot_internal_annotations": false,
  "grok_bot_internal_model_composer_label": false,
  "grok_bot_mcp_desktop_stdio": true,
  "grok_bot_scim_okta_create_bot_with_team_picker": false,
  "sand_desktop_voice_connect_redial_kill_switch": false,
  "sand_voice_call_sleep_redial_kill_switch": false,
  "sand_local_cua_permission_guidance": true,
  "sand_local_cua_unified_permission": true,
  "grok_bot_wide_workspace": false,
  "grok_bot_library_contributor_pages_kill_switch": false,
  "grok_bot_library_older_history_sentinel_kill_switch": false,
  "grok_bot_library_orders_archive_kill_switch": false,
  "grok_bot_library_pinned_filter_kill_switch": false,
  "grok_bot_library_page_pin_kill_switch": false,
  "sand_store_put_timeout_fallback_kill_switch": false,
  "sand_store_upload_monotonic_expiry_kill_switch": false,
  "sand_dictation_audio_context_prewarm_kill_switch": false,
  "sand_bot_scoped_custom_mcp_detail_kill_switch": false,
  "sand_oauth_handoff_retire_on_complete_kill_switch": false,
  "sand_composer_voice_call_post_send_hold_kill_switch": false,
  "sand_desktop_handoff_preview_cover_kill_switch": false,
  "sand_local_cua_live_view": false,
  "sand_local_cua_stop_card": true,
  "sand_local_cua_always_allow_card": true,
  "sand_slack_revised_draft_mention_formatting": true,
  "sand_transcript_server_tail": true,
  "sand_user_form": true,
  "sand_widget_v0": true
});

/**
 * Sanitized baseline dynamic configs aligned with Grok Bot 1.17.0 (zero PII, tokens, or API keys).
 */
export const DEFAULT_STATSIG_DYNAMIC_CONFIGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = Object.freeze({
  "sand_share_bot_export_policy": {
    "policy": "all"
  },
  "sand_usage_breakdown": {
    "enabled": false,
    "enabled_v2": true,
    "include_credits": false,
    "by_automation": true
  },
  "sand_feedback_support_email_only": {
    "mobile": false,
    "desktop": false
  },
  "grok_bot_action_card_context": {
    "email-draft": false,
    "slack-draft": false,
    "mail-approval": false,
    "phone-call": false,
    "drive-approval": false,
    "imessage-draft": false,
    "x-message": false,
    "github-approval": false,
    "calendar-approval": false
  },
  "grok_bot_places_map": {
    "mapbox_access_token": "",
    "mapbox_style": "",
    "mapbox_dark_style": "",
    "google_map_tiles_api_key": ""
  },
  "grok_bot_hotels_map": {
    "mapbox_access_token": "",
    "mapbox_style": "",
    "mapbox_dark_style": ""
  },
  "grok_bot_photo_proof_revocations": {},
  "sand_connect_apps_collapse": {
    "min_connected_apps": 4
  },
  "grok_bot_desktop_topup_presets": {
    "amounts_cents": [
      2000,
      5000,
      10000,
      25000
    ],
    "team_seat_presets_cents": [
      {
        "min_seats": 1,
        "amounts_cents": [
          5000,
          10000,
          25000,
          100000
        ]
      },
      {
        "min_seats": 4,
        "amounts_cents": [
          10000,
          25000,
          100000,
          250000
        ]
      },
      {
        "min_seats": 11,
        "amounts_cents": [
          25000,
          100000,
          250000,
          500000
        ]
      }
    ],
    "auto_top_up_defaults": {
      "plan_amounts_cents": {
        "plus": 2000,
        "premium": 2000,
        "super": 5000,
        "ultra": 10000
      },
      "team_seat_amounts_cents": [
        {
          "min_seats": 1,
          "amount_cents": 10000
        },
        {
          "min_seats": 4,
          "amount_cents": 25000
        },
        {
          "min_seats": 11,
          "amount_cents": 100000
        }
      ],
      "threshold_max_cents": 10000
    }
  },
  "grok_bot_referral_credits_offer": {
    "maxCreditUsd": 25,
    "paidCreditUsdCents": 2500,
    "emailCreditUsdCents": 0,
    "creditTtlDays": null,
    "launchAt": "2026-12-17T01:00:00Z"
  },
  "grok_bot_desktop_mcp_servers_poll": {
    "interval_ms": 30000,
    "focus_refetch_min_age_ms": null
  },
  "grok_bot_one_tap_upgrade": {
    "success_prompt_hide_after_seconds": 2
  },
  "grok_bot_training_opt_in_upsell_copy": {
    "limits_title": "You've hit your usage limits",
    "limits_body": "Access more usage and get the most out of Bot when you share data to help us improve.",
    "limits_reset_button": "Reset limits",
    "limits_upgrade_button": "Upgrade",
    "limits_consent_title": "Get additional Grok Bot usage.",
    "limits_consent_body": "You can reset your limit by allowing your data and interactions to be used to improve Grok Bot. Please review your settings across the services.",
    "one_time_consent_title": "Help improve Grok Bot",
    "one_time_consent_body": "Would you like to allow your data and interactions to be used to train and improve Grok Bot?",
    "consent_allow_button": "Allow",
    "consent_decline_button": "No, thanks",
    "privacy_link_lead": "Please review your settings across the services.",
    "privacy_link_text": "Learn more about your privacy options",
    "privacy_link_accessibility_label": "Learn more about your privacy options",
    "result_reset_title": "Limits reset!",
    "result_reset_body": "Thank you for helping us improve Grok Bot. Please enjoy your reset usage limits.",
    "result_saved_title": "Thank you!",
    "result_saved_body": "Your choice is saved. Thank you for helping us improve Grok Bot.",
    "result_done_button": "Done",
    "toast_success": "Thanks for helping improve Grok Bot",
    "toast_refused": "Data sharing can't be turned on for this account.",
    "toast_failed": "Couldn't turn on data sharing. Try again.",
    "close_accessibility_label": "Close",
    "usage_card_reset_button": "Reset limit",
    "settings_reset_row_title": "Help us improve the model",
    "usage_banner_title": "Get additional Grok Bot usage",
    "usage_banner_body": "Access more usage and get the most out of Bot when you share data to help us improve.",
    "usage_banner_button": "Turn on data sharing",
    "toast_privacy_link_text": "Learn more",
    "result_toast_body": "Please review your settings across the services. {link}.",
    "result_toast_link_text": "Learn more",
    "result_toast_link_accessibility_label": "Learn more about your privacy options"
  },
  "grok_bot_data_sharing_settings_copy": {
    "row_title": "Data sharing",
    "page_title": "Data sharing",
    "toggle_title": "Improve Grok Bot and more",
    "toggle_description": "We may store and use your data and interactions to improve our products, services and models for everyone. Please review your settings across the services. We take measures to ensure your privacy is protected throughout the process."
  },
  "sand_tasks_config": {
    "enabled": false,
    "no_interim_main_chat_updates_enabled": false,
    "threads_working_row_enabled": true
  },
  "gb_invites_config": {
    "desktop_placement": [
      "settings",
      "account_menu"
    ],
    "mobile_placement": [
      "bot",
      "settings"
    ],
    "flows": [
      "team_invite",
      "start_team"
    ],
    "invite_link_sand_min_version": "1.4.0",
    "invite_link_sand_mobile_min_version": "1.29.0"
  },
  "sand_page_config": {
    "consent_closes_max": 3,
    "read_gap_ms": 2000,
    "call_wait_ms": 120000,
    "read_max_bytes": 131072,
    "call_limit": {
      "per_opening": 1000,
      "per_hour": 120
    },
    "call_rate": {
      "per_second": 3,
      "burst": 10
    },
    "permission": {
      "rules": "simple",
      "ask_ui": "simple",
      "pending_calls_max": 5
    },
    "host_support": {
      "sand-desktop": {
        "reads": "1.7.0",
        "writes": "1.7.0",
        "routines": "1.7.0"
      },
      "sand-mobile": {
        "reads": "1.30.0",
        "writes": "1.30.0",
        "routines": "1.30.0"
      }
    },
    "source_read_client_types": [
      "grok-bot-computer-hub"
    ]
  },
  "grok_bot_projects": {
    "grok_bot_project_threading": false,
    "grok_bot_project_always_listen": true,
    "grok_bot_project_thread_view": false,
    "grok_bot_project_treatments": false,
    "grok_bot_project_lhs_section": false,
    "session_per_thread": false,
    "grok_bot_project_inbox": false,
    "grok_bot_project_bot_relay": false,
    "grok_bot_project_fast_ack": false,
    "grok_bot_project_tasks": false,
    "grok_bot_project_task_activity": false,
    "grok_bot_project_task_inbox": false
  },
  "grok_bot_one_tap_buy_credits": {
    "success_prompt_hide_after_seconds": 2
  },
  "grok_bot_offer_aware_upsell_config": {
    "enabled": false,
    "home": false,
    "settings": false,
    "usage_limit": false,
    "upgrade": false,
    "campaign_chip": false
  },
  "grok_bot_app_open_paywall_copy": {
    "hero-image-url": "",
    "title": "",
    "subtitle": "",
    "button-title": "",
    "fatigue-days": -1,
    "unique-key": ""
  },
  "sand_mobile_configurable_sheet": {
    "desktop-enabled": false,
    "id": "",
    "placement": "",
    "enabled": true,
    "fatigue-days": -1,
    "max-show-count": 0,
    "hero-image-url": "",
    "title": "",
    "subtitle": "",
    "button-title": "",
    "button-link": "",
    "button-action": ""
  },
  "grok_bot_shopping_feed_client_config": {
    "prefetchOn": "carousel_swipe",
    "preloadPausedHoursPT": [
      5,
      11
    ],
    "feed_allow_zdr_users": false
  }
});

export interface StatsigFeatureGateWireEntry {
  readonly name: string;
  readonly value: boolean;
  readonly rule_id: string;
  readonly id_type: "userID";
  readonly secondary_exposures: readonly never[];
}

export interface StatsigDynamicConfigWireEntry {
  readonly name: string;
  readonly value: Readonly<Record<string, unknown>>;
  readonly rule_id: string;
  readonly group: string;
  readonly is_device_based: boolean;
  readonly id_type: "userID";
  readonly secondary_exposures: readonly never[];
}

export interface BuildStatsigBootstrapOptions {
  readonly userId?: number | string;
  readonly nowMs?: number;
  readonly featureGateOverrides?: Readonly<Record<string, boolean>>;
  readonly dynamicConfigOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export type StatsigBootstrapRpcPayload = {
  readonly config: string;
  readonly notModified: false;
  readonly responseHash: string;
};

/**
 * Builds the `aiserver.v1.AnalyticsService/BootstrapStatsig` response.
 *
 * IMPORTANT: `electron-main` (`main-app.cjs`) ignores `notModified` and treats any missing or
 * empty `config` string (remember empty strings are omitted in Proto3 JSON!) as `{ kind: "unavailable" }`.
 * Therefore `BootstrapStatsig` MUST always return a non-empty `config` JSON string and `notModified: false`,
 * even when the request supplies a matching `previousResponseHash`.
 */
export function buildStatsigBootstrapResponse(
  options?: BuildStatsigBootstrapOptions,
): StatsigBootstrapRpcPayload {
  const userIdStr = String(options?.userId ?? 1);
  const mergedGates: Record<string, boolean> = {
    ...DEFAULT_STATSIG_FEATURE_GATES,
    ...(options?.featureGateOverrides ?? {}),
  };

  const featureGatesWire: Record<string, StatsigFeatureGateWireEntry> = {};
  for (const [gateName, rawValue] of Object.entries(mergedGates)) {
    const hashedName = statsigDjb2Hash(gateName);
    const value = gateName.includes("kill_switch") ? false : Boolean(rawValue);
    featureGatesWire[hashedName] = {
      name: hashedName,
      value,
      rule_id: "default",
      id_type: "userID",
      secondary_exposures: [],
    };
  }

  const mergedConfigs: Record<string, Readonly<Record<string, unknown>>> = {
    ...DEFAULT_STATSIG_DYNAMIC_CONFIGS,
    ...(options?.dynamicConfigOverrides ?? {}),
  };

  const dynamicConfigsWire: Record<string, StatsigDynamicConfigWireEntry> = {};
  for (const [cfgName, cfgObj] of Object.entries(mergedConfigs)) {
    const hashedName = statsigDjb2Hash(cfgName);
    dynamicConfigsWire[hashedName] = {
      name: hashedName,
      value: cfgObj,
      rule_id: "default",
      group: "default",
      is_device_based: false,
      id_type: "userID",
      secondary_exposures: [],
    };
  }

  const stablePayload = {
    has_updates: true,
    hash_used: "djb2" as const,
    user: { userID: userIdStr },
    evaluated_keys: { userID: userIdStr },
    feature_gates: featureGatesWire,
    dynamic_configs: dynamicConfigsWire,
    layer_configs: {},
    param_stores: {},
    sdkInfo: {
      sdkType: "statsig-server-core-node",
      sdkVersion: "0.1.0",
    },
    sdkParams: {},
  };

  const responseHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(stablePayload))
    .digest("hex")
    .slice(0, 16);

  const fullPayload = {
    ...stablePayload,
    time: options?.nowMs ?? Date.now(),
  };

  return {
    config: JSON.stringify(fullPayload),
    notModified: false,
    responseHash,
  };
}
