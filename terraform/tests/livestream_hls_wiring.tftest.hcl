# Proves the livestream HLS switch and the WebRTC Viewer limit reach the instance
# env, and render nothing at their defaults. Module-scoped, mocked provider.

mock_provider "aws" {}

variables {
  # Required (no-default) module inputs — dummies, never applied.
  region                 = "ap-south-1"
  project_name           = "flylive-audio"
  environment            = "production"
  ssh_public_key_path    = "./tests/fixtures/id_ed25519.pub"
  instance_profile_name  = "mock-profile"
  msab_security_group_id = "sg-mock"
  public_subnet_ids      = ["subnet-mock-a", "subnet-mock-b"]
  target_group_arn       = "arn:aws:elasticloadbalancing:ap-south-1:111111111111:targetgroup/mock/abc"
  ecr_repo_url           = "111111111111.dkr.ecr.ap-south-1.amazonaws.com/flylive-audio/msab"
  redis_host             = "mock-redis"
  redis_cache_host       = "mock-redis-cache"
  image_tag              = "sha-deadbeef"
}

run "livestream_hls_reaches_the_instance_env_without_the_broadcast_tier" {
  command = plan

  module {
    source = "./modules/autoscaling"
  }

  variables {
    livestream_hls_enabled = true
    broadcast_hls_enabled  = false
    hls_r2_endpoint        = "https://mockaccount.r2.cloudflarestorage.com"
    hls_r2_bucket          = "mock-live-hls"
    hls_public_base_url    = "https://live.example.com"
  }

  assert {
    condition     = strcontains(output.user_data_rendered, "\nLIVESTREAM_HLS_ENABLED=true\n")
    error_message = "livestream_hls_enabled = true must render LIVESTREAM_HLS_ENABLED=true"
  }

  assert {
    condition     = strcontains(output.user_data_rendered, "\nHLS_R2_ENDPOINT=${var.hls_r2_endpoint}\n") && strcontains(output.user_data_rendered, "\nHLS_R2_BUCKET=${var.hls_r2_bucket}\n") && strcontains(output.user_data_rendered, "\nHLS_PUBLIC_BASE_URL=${var.hls_public_base_url}\n")
    error_message = "The livestream tier needs the shared R2 endpoint, bucket and public base URL"
  }

  assert {
    condition     = strcontains(output.user_data_rendered, "\nBROADCAST_HLS_ENABLED=false\n")
    error_message = "Enabling the livestream tier must not enable the broadcast tier"
  }
}

run "webrtc_viewer_limit_reaches_the_instance_env_when_set" {
  command = plan

  module {
    source = "./modules/autoscaling"
  }

  variables {
    livestream_webrtc_viewer_limit = 50
  }

  assert {
    condition     = strcontains(output.user_data_rendered, "\nLIVESTREAM_WEBRTC_VIEWER_LIMIT=50\n")
    error_message = "A set livestream_webrtc_viewer_limit must be rendered into the instance env"
  }
}

run "defaults_render_no_livestream_lines" {
  command = plan

  module {
    source = "./modules/autoscaling"
  }

  assert {
    condition     = !strcontains(output.user_data_rendered, "\nLIVESTREAM_HLS_")
    error_message = "By default the instance env must carry no LIVESTREAM_HLS_* line"
  }

  assert {
    condition     = !strcontains(output.user_data_rendered, "\nLIVESTREAM_WEBRTC_")
    error_message = "By default the instance env must carry no LIVESTREAM_WEBRTC_* line"
  }
}
